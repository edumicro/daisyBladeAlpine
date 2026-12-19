'use strict'

import { request, joinUrl, latestOnly, answerShapes, isCanceled } from './http.js'
import { modelBinding, modelOfElement, isEmptyValue, writeValue, announceWhenItChanges } from './modelBinding.js'
import { withConfig } from './factoryConfig.js'

// Every server call of this file goes through request() (see http.js): the client injected with
// registerDaisyBlade(), else window.axios, else fetch.
let injectedDeps = {}
const http = options => request(options, injectedDeps)

// A canceled request (an interceptor, an AbortController of the app) is not a failure: no error is shown and `loading` is left to
// the request that took over. Axios marks it with `isCancel`/`ERR_CANCELED`; the fetch fallback of http.js with the same code.
const wasCanceled = error => isCanceled(error, injectedDeps.axios ?? globalThis.window?.axios)

// Texts for the user come translated from Blade, inside `config.messages` (e.g. `{ loadFailed: 'No se pudo…' }`).
// `fallback` (English) is for views that do not pass them, such as a copy published before 2.4.
const messageOf = (config, key, fallback) => config.messages?.[key] ?? fallback

// ── localStorage: the `dbl_` keys ───────────────────────────────────────────

/**
 * Reads a localStorage key of the 3.x line (`dbl_sidebar`).
 * The 2.x line wrote the same keys with the prefix `db_` instead of `dbl_`. If only the old key exists,
 * its value is moved to the new key once (and the old key removed), so nobody loses what was saved.
 * `storage` is a parameter so the function can be tested without a browser.
 */
const readStored = (storage, key) => {
    const current = storage.getItem(key)
    if (current !== null) return current
    const legacyKey = key.replace(/^dbl_/, 'db_')
    const legacy = storage.getItem(legacyKey)
    if (legacy === null) return null
    storage.setItem(key, legacy)
    storage.removeItem(legacyKey)
    return legacy
}

// ── Tipo 2: local Alpine state, no server calls ────────────────────────────

// Every view starts its component the same way: `x-data="dblName(@js($config))"`. The factory gets
// the configuration as one object; nothing from PHP is glued into JavaScript text.

// actions.modal: closed at the start; it opens with `dbl-modal-open` (see the view). It takes no configuration.
const dblModal = () => ({
    open: false,
    // Opening moves the focus into the dialog (its panel, `x-ref="panel"`), so a keyboard user does not stay behind it.
    show() {
        this.open = true
        this.$nextTick?.(() => this.$refs?.panel?.focus())
    },
    hide() { this.open = false },
    toggle() { this.open ? this.hide() : this.show() },
})

// The container of the toasts that come from the order `dbl-toast-show` ({ message, type?, duration? }).
const dblToast = withConfig({ duration: 4000 }, (config) => {
    let sequence = 0    // ids of the toasts: Date.now() repeats when two arrive in the same millisecond, and removing one removed both

    return {
        toasts: [],
        // The order of the window: the duration of the prop is the default of the toasts that do not bring theirs.
        show(detail = {}) {
            this.add(detail.message, detail.type ?? 'info', detail.duration ?? config.duration)
        },
        add(message, type = 'info', duration = 4000) {
            const id = ++sequence
            this.toasts.push({ id, message, type })
            if (duration > 0) setTimeout(() => this.remove(id), duration)
        },
        remove(id) {
            this.toasts = this.toasts.filter(t => t.id !== id)
        },
    }
})

// One toast that is already in the page (`<x-dbl::feedback.toast message="...">`); it can close itself.
const dblToastSingle = withConfig({ autoClose: false, duration: 4000 }, (config) => ({
    visible: true,
    init() {
        if (config.autoClose) setTimeout(() => { this.visible = false }, config.duration)
    },
}))

// navigation.tabs: tabs whose panels are already in the page. `active` is the index of the open one.
const dblTabs = withConfig({ active: 0 }, (config) => ({
    active: config.active,
    select(index) { this.active = index },
    isActive(index) { return this.active === index },
}))

// navigation.steps: the steps with Back / Next. `current` counts from 1.
const dblSteps = withConfig({ current: 1, total: 0 }, (config) => ({
    current: config.current,
    total: config.total,
    go(step) {
        this.current = step
        this.$dispatch('dbl-steps-step-changed', { step: this.current })
    },
    prev() { if (this.current > 1) this.go(this.current - 1) },
    next() { if (this.current < this.total) this.go(this.current + 1) },
}))

// display.carousel: one slide visible at a time.
const dblCarousel = withConfig({ total: 0 }, (config) => ({
    active: 0,
    total: config.total,
    go(index) { this.active = index },
    prev() { this.active = (this.active - 1 + this.total) % this.total },
    next() { this.active = (this.active + 1) % this.total },
}))

// display.text-rotate: changes the visible text every `duration` ms when `autoRotate` is on.
const dblTextRotate = withConfig({ texts: [], autoRotate: false, duration: 3000 }, (config) => {
    let timer = null    // out of the reactive object: Alpine does not need to watch it

    return {
        current: 0,
        texts: config.texts,
        init() {
            if (config.autoRotate && this.texts.length > 1) timer = setInterval(() => this.next(), config.duration)
        },
        next() { this.current = (this.current + 1) % this.texts.length },
        destroy() { clearInterval(timer) },
    }
})

// form.repeater: a list of rows that the user can add and remove.
// config: { name, rows, emptyRow, min, max }. Announces `dbl-repeater-changed` { name, rows } after every change.
const dblRepeater = withConfig({ name: '', rows: [], emptyRow: {}, min: 0, max: 0 }, (config) => ({
    rows: config.rows,
    get canRemove() { return !config.min || this.rows.length > config.min },
    get canAdd() { return !config.max || this.rows.length < config.max },
    add() {
        // A copy of the empty row: every new row starts from the defaults of the fields, and none shares an object with another.
        this.rows.push(JSON.parse(JSON.stringify(config.emptyRow)))
        this.notify()
    },
    remove(index) {
        if (!this.canRemove) return
        this.rows.splice(index, 1)
        this.notify()
    },
    notify() { this.$dispatch('dbl-repeater-changed', { name: config.name, rows: this.rows }) },
}))

// ── form.select with `searchable` ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Evaluate the expression of `process-results`, the ONE expression of the library: it has to RETURN a value (the rows), which an
 * event cannot do. (Everything that only announces something is an event: `dbl-select-changed`, `dbl-select-failed`.) It is evaluated as
 * Alpine does with `x-on:click="..."`, in the scope of the caller's elements plus the names in `scope` (`response`). It travels
 * as a TEXT inside the configuration (`@js($config)`), never glued into JavaScript by Blade.
 */
const evaluateExpression = (element, expression, scope) => globalThis.window?.Alpine?.evaluate(element, expression, { scope })

/**
 * The query-string params of one search: the fixed `params`, the value of the control we depend on under that control's name,
 * the typed text under `query-param`, and `limit`. Ours win over the caller's, so a `params` cannot hide the search itself.
 */
const searchParams = (config, text, dependencyValue, page = 1) => ({
    ...config.params,
    ...dependencyParams(config.dependsOn, dependencyValue),
    [config.queryParam]: text,
    limit: config.limit,
    // The first page carries no `page`: an endpoint that knows nothing about our paging works as it always did.
    ...(page > 1 ? { [config.pageParam]: page } : {}),
})

/**
 * May there be a next page? If the server says so (`pagination: { more }`) it is believed; if not, it is deduced by counting: as
 * many rows as the `limit` means there may be more, fewer (or none) means the end. A total that is an exact multiple of the limit
 * costs one last request that comes back empty.
 */
const mayHaveMore = (body, rowCount, limit) => (typeof body?.pagination?.more === 'boolean' ? body.pagination.more : rowCount >= limit)

// form.select with `searchable` (a text box that filters the options, flat { value: label } or grouped { group: { value: label } })
// and with `search-url` (the same text box, but WHAT TO SHOW is asked of the server while the user types).
// config: { name, search (the text to show at the start), chosen, options, id, messages, + the ones of `search-url`: searchUrl,
// queryParam, pageParam, params, dependsOn, limit, minChars, debounce, allowFreeText, optionLabel, processResults }.
// Announces `dbl-select-changed` { name, value } (+ `row` with `search-url`) and, if a search fails, `dbl-select-failed` { name, error }. With `search-url` the hidden input sends the KEY under `name`
// and the text box sends the typed text under `{name}_text`: both travel always, with or without JavaScript.
const dblSelectSearch = withConfig({
    name: '', search: '', chosen: '', options: {}, id: '', messages: {},
    searchUrl: '', queryParam: 'q', pageParam: 'page', params: {}, dependsOn: '', limit: 20, minChars: 2, debounce: 250,
    allowFreeText: false, optionLabel: 'text', processResults: '',
}, (config) => ({
    search: config.search,
    open: false,
    choosing: false,   // true while choose() writes the label in the text box
    active: -1,        // position in `flatList` of the option the keyboard (or the mouse) is on; -1 = none

    options: config.options,
    get isGrouped() {
        if (config.searchUrl) return false
        const first = Object.values(this.options)[0]
        return typeof first === 'object' && first !== null
    },
    // The options whose label or value contains what was typed (the groups that keep none disappear).
    get filtered() {
        if (!this.search) return this.options
        const q = this.search.toLowerCase()
        const matching = items => Object.fromEntries(
            Object.entries(items).filter(([key, label]) => String(label).toLowerCase().includes(q) || String(key).toLowerCase().includes(q)),
        )
        if (!this.isGrouped) return matching(this.options)
        const result = {}
        for (const [group, items] of Object.entries(this.options)) {
            const found = matching(items)
            if (Object.keys(found).length > 0) result[group] = found
        }
        return result
    },
    // One flat list for x-for: a header for each group, then its options. With `search-url` the server's rows, in ITS order
    // (an object would reorder numeric ids).
    get flatList() {
        if (config.searchUrl) return this.results.map(row => ({ type: 'option', key: row.id, label: row.text, row: row.row }))
        if (!this.isGrouped) return Object.entries(this.filtered).map(([key, label]) => ({ type: 'option', key, label: String(label) }))
        const list = []
        Object.entries(this.filtered).forEach(([group, items], index) => {
            list.push({ type: 'group', label: group, first: index === 0 })
            Object.entries(items).forEach(([key, label]) => list.push({ type: 'option', key, label: String(label) }))
        })
        return list
    },
    get isEmpty() { return this.flatList.filter(item => item.type === 'option').length === 0 },
    // The text box of this mode. It takes the attributes of the caller (x-model, @input...), so the component finds it by its type.
    get textBox() { return this.$root?.parentElement?.querySelector('input[type="text"]') ?? null },
    // The chosen KEY: what the `x-model` of the caller reads and writes (`x-modelable="chosen"` in the view). '' = nothing chosen.
    // `shown` is the key whose label the text box shows now: when `chosen` is another one, it was changed from outside.
    chosen: config.chosen,
    shown: String(config.chosen),
    starting: true,   // true while the page starts: x-modelable copies the model into `chosen` a moment AFTER the first sync()
    init() {
        this.$nextTick(() => { this.starting = false })
        this.listenToTheTextBox()
        if (config.searchUrl) this.startSearching()
    },
    // The text box is the caller's control and lives OUTSIDE this scope (so that their `x-ref`, `$root` and data stay theirs): the
    // component finds it beside its own element and listens to it from here. Typing, focus and keys reach it as plain DOM events.
    listenToTheTextBox() {
        const box = this.textBox
        if (!box) return
        box.addEventListener('input', event => this.typed(event.target.value))
        box.addEventListener('focusin', () => this.opened())
        box.addEventListener('keydown', event => this.onKeydown(event))
    },
    // A click anywhere in the page (the window hears them all) closes the list, except in the text box and the list themselves.
    closeWhenOutside(event) {
        if (!this.$root.parentElement.contains(event.target)) this.close()
    },
    close() { this.open = false; this.active = -1 },
    // The box got the focus. With a search, a choice already made does not open a list of hints by itself (typing or ↓ does).
    opened() {
        if (config.searchUrl && String(this.chosen ?? '') !== '') return
        this.open = true
    },

    // ── The keyboard: ↓ ↑ move, Enter chooses, Esc closes, Tab leaves ──
    onKeydown(event) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            this.open = true
            if (config.searchUrl && !this.results.length && this.state === 'idle') this.askNow()
            this.move(event.key === 'ArrowDown' ? 1 : -1)
        } else if (event.key === 'Enter') {
            const item = this.open ? this.flatList[this.active] : null
            if (item) { event.preventDefault(); this.choose(item) }
            else if (this.open && this.active === this.moreIndex && this.canLoadMore) { event.preventDefault(); this.loadMore() }
        } else if (event.key === 'Escape') {
            if (!this.open) return
            event.preventDefault()
            event.stopPropagation()
            this.close()
        } else if (event.key === 'Tab') {
            this.close()
        }
    },
    // Moves to the next (or previous) OPTION of the list, skipping the headers of the groups, and wraps around.
    move(step) {
        const positions = this.flatList.map((item, index) => (item.type === 'option' ? index : -1)).filter(index => index >= 0)
        if (this.canLoadMore) positions.push(this.moreIndex)    // the "more" button is the last stop
        if (!positions.length) return
        const at = positions.indexOf(this.active)
        this.active = positions[at === -1 ? (step > 0 ? 0 : positions.length - 1) : (at + step + positions.length) % positions.length]
        this.$nextTick(() => this.textBox?.ownerDocument?.getElementById(this.optionId(this.active))?.scrollIntoView?.({ block: 'nearest' }))
    },
    optionId(index) { return `${config.id}-option-${index}` },

    // `chosen` IS the model of the caller (x-modelable): this is how the shared rule of modelBinding.js reads and writes it.
    get binding() { return modelBinding({ get: () => this.chosen, set: key => { this.chosen = key } }) },
    // Keeps the text box and the hidden input in step with `chosen` (the view calls it from an x-effect).
    sync() {
        // The rule of modelBinding.js, only while starting: a model with a key wins, an empty one receives the `value` of the view.
        // Later, an empty model is the page resetting the field, and the box must empty.
        if (this.starting) this.binding.reconcile(config.chosen)
        const key = this.chosen === null || this.chosen === undefined ? '' : String(this.chosen)
        if (key !== this.shown) {
            // Changed from outside (the model): the box shows the label of that key, or nothing.
            this.shown = key
            this.search = key === '' ? '' : this.labelOf(key)
        }
        writeValue(this.$refs.value, key)
        const box = this.textBox
        if (box && box.value !== this.search) box.value = this.search
        this.syncAria(box)
    },
    // What a screen reader needs from the text box (it is a combobox): is the list open, which option is on, is it busy.
    syncAria(box) {
        if (!box?.setAttribute) return
        box.setAttribute('aria-expanded', String(this.open))
        if (this.open && this.active >= 0) box.setAttribute('aria-activedescendant', this.optionId(this.active))
        else box.removeAttribute?.('aria-activedescendant')
        if (!config.searchUrl) return
        box.setAttribute('aria-busy', String(this.state === 'loading' || this.loadingMore))
        // Not `allow-free-text`: text that is no choice would pass `required` on the box, but the key field stays empty.
        const unchosen = !config.allowFreeText && this.search !== '' && String(this.chosen ?? '') === ''
        box.setCustomValidity?.(unchosen ? (config.messages.chooseFromList ?? 'Choose an option from the list') : '')
        // Disabled while the control we depend on is empty, but only if WE disabled it (as the remote select does).
        if (this.waiting) { box.disabled = true; this.disabledByUs = true } else if (this.disabledByUs) { box.disabled = false; this.disabledByUs = false }
    },
    // The label of an option, flat or grouped ('' if there is no option with that key).
    labelOf(key) {
        if (config.searchUrl) return this.results.find(row => String(row.id) === key)?.text ?? (key === String(config.chosen) ? config.search : this.search)
        const groups = this.isGrouped ? Object.values(this.options) : [this.options]
        for (const items of groups) if (key in items) return String(items[key])
        return ''
    },
    // The user typed in the text box (called by the `input` that rises to the box around it).
    typed(text) {
        this.search = text
        if (this.choosing) return
        this.active = -1
        // What is typed no longer is the option that was chosen: the model and the form must not keep its key.
        if (String(this.chosen ?? '') !== '') {
            this.shown = ''
            this.binding.write('')
            writeValue(this.$refs.value, '')
            this.$dispatch('dbl-select-changed', config.searchUrl ? { name: config.name, value: '', row: null } : { name: config.name, value: '' })
        }
        if (config.searchUrl) {
            this.scheduleSearch(text)
        }
    },
    // The user chose an option: the model gets its key, the text box shows its label, the hidden input (x-ref="value") gets the key.
    choose(item) {
        this.search = item.label
        this.close()
        this.shown = String(item.key)
        this.binding.write(item.key)
        // Telling the text box with an `input` lets an `@input` of the caller see the label (`choosing` stops typed() from emptying the choice).
        const box = this.textBox
        if (box) {
            this.choosing = true
            box.value = item.label
            box.dispatchEvent(new Event('input', { bubbles: true }))
            this.choosing = false
        }
        writeValue(this.$refs.value, String(item.key))
        this.$dispatch('dbl-select-changed', config.searchUrl ? { name: config.name, value: item.key, row: item.row ?? null } : { name: config.name, value: item.key })
    },

    // ── With `search-url`: asking the server what to show ──
    results: [],            // [{ id, text, row }] of the last answer that counts
    state: 'idle',          // idle | loading | ready | error
    waiting: false,         // true while the control we depend on is empty: nothing is asked
    disabledByUs: false,
    parentKey: null,        // the value of the control we depend on for which the list is valid
    latest: latestOnly(),   // only the newest request counts (see latestOnly in http.js)
    timer: null,            // the debounce
    controller: null,       // the AbortController of the request in flight
    failure: false,         // true when the component paints its own error message (a listener of `dbl-select-failed` that cancels the event silences it)
    page: 1,                // the last page asked (the first one carries no `page` param)
    more: false,            // may there be a next page? (the server's `pagination.more`, else counted: see mayHaveMore)
    loadingMore: false,     // the "more" button is waiting for its page
    moreFailed: false,      // the next page failed: the rows already shown stay, and the button offers to try again

    // The field (hidden input: the KEY) and the text box (`{name}_text`) are both in the HTML from the start and both always travel.
    startSearching() {
        this.$nextTick(() => this.followTheParent())
    },
    // The text of the message that stands for the state, in words (never an empty box). '' = the list has options to show.
    get statusText() {
        const messages = config.messages
        if (this.state === 'error') return this.failure ? (messages.loadFailed ?? 'Could not load the results') : ''
        if (this.state === 'loading') return messages.searching ?? 'Searching...'
        if (this.search.length < config.minChars) return messages.minChars ?? `Type at least ${config.minChars} characters`
        if (this.state === 'ready' && !this.results.length) return messages.empty ?? 'Nothing matches that'
        return ''
    },
    get hasRetry() { return this.state === 'error' && this.failure },

    // ── The "more" button at the end of the list (no infinite scroll: a button is reachable with the keyboard) ──
    get canLoadMore() { return !!config.searchUrl && this.state === 'ready' && this.more && this.results.length > 0 },
    get moreIndex() { return this.flatList.length },    // its position for the keyboard: right after the last option
    get moreText() {
        const messages = config.messages
        if (this.loadingMore) return messages.loadingMore ?? 'Loading'
        return this.moreFailed ? (messages.moreFailed ?? 'Could not load more. Try again') : (messages.more ?? 'Show more')
    },

    scheduleSearch(text) {
        clearTimeout(this.timer)
        this.cancelSearch()
        this.results = []
        this.open = true
        if (text.length < config.minChars || this.waiting) return
        this.state = 'loading'
        this.timer = setTimeout(() => this.runSearch(text), config.debounce)
    },
    askNow() { if (this.search.length >= config.minChars && !this.waiting) this.runSearch(this.search) },
    retry() { return this.runSearch(this.search) },
    // Whatever is in flight or waiting for its turn is old from now on, and nothing is asked.
    cancelSearch() {
        clearTimeout(this.timer)
        this.controller?.abort()
        this.latest.cancel()
        this.state = 'idle'
        this.loadingMore = false
    },

    // Ask the server. It never throws: every way of failing ends in `fail()`, and `state` never stays at 'loading'.
    async runSearch(text) {
        clearTimeout(this.timer)
        this.controller?.abort()    // the request in flight is old (and a cancellation is not an error: see fail())
        const controller = this.controller = new AbortController()
        this.state = 'loading'
        this.loadingMore = false
        const outcome = await this.latest.run(() => this.askPage(text, 1, controller))
        if (outcome.stale) return    // a newer search took over (or the text went below the minimum): it owns the state
        if (outcome.error) return this.fail(outcome.error)
        this.results = outcome.value.rows
        this.more = outcome.value.more
        this.page = 1
        this.moreFailed = false
        this.active = -1
        this.failure = false
        this.state = 'ready'
    },
    // One request: the rows of the page and whether there may be a next one.
    async askPage(text, page, controller) {
        const params = searchParams(config, text, this.dependencyValue(), page)
        const { data } = await http({ url: config.searchUrl, params, signal: controller.signal })
        const rows = this.readAnswer(data)
        return { rows, more: mayHaveMore(data, rows.length, config.limit) }
    },
    // The "more" button: the next page is ASKED AND ADDED to the rows. If it fails the rows stay and the button offers to try again.
    async loadMore() {
        if (!this.canLoadMore || this.loadingMore) return
        const page = this.page + 1
        const controller = this.controller = new AbortController()
        this.loadingMore = true
        this.moreFailed = false
        const outcome = await this.latest.run(() => this.askPage(this.search, page, controller))
        if (outcome.stale) return    // a newer search took over: it reset `loadingMore` itself
        this.loadingMore = false
        if (outcome.error) {
            if (isCanceled(outcome.error)) return
            console.error('dblSelectSearch: could not load the next page', outcome.error)
            this.moreFailed = !this.announceFailure(outcome.error)
            return
        }
        this.results = [...this.results, ...outcome.value.rows]
        this.page = page
        this.more = outcome.value.more
    },
    // The rows of the answer: the caller's `process-results` if it wrote one (it gets the whole body), else the forms of `answerShapes.searchResults`.
    readAnswer(data) {
        if (!config.processResults) return answerShapes.searchResults(data, config.searchUrl, config.optionLabel)
        const rows = this.runExpression(config.processResults, { response: data })
        return answerShapes.searchResults(rows, config.searchUrl)    // `process-results` wins: its rows say `text`, `option-label` is not read
    },
    // Runs the `process-results` expression. Its exceptions go on: a `process-results` that fails is a failed search.
    runExpression(expression, scope) {
        return evaluateExpression(this.$root.parentElement, expression, scope)
    },
    // Announces that a request failed: `dbl-select-failed` { name, error } (`error.response.status` and `.data`, as everywhere in the
    // library). CANCELABLE: a listener that calls `preventDefault()` says "I paint it myself" and the component keeps quiet.
    // Returns true when somebody canceled it.
    announceFailure(error) {
        const event = new CustomEvent('dbl-select-failed', { bubbles: true, cancelable: true, detail: { name: config.name, error } })
        this.$root.dispatchEvent(event)
        return event.defaultPrevented
    },
    // A search failed (a 500, a 404, a JSON nobody can read, a `process-results` that threw). What was chosen stays as it is.
    fail(error) {
        // A canceled request is not a failure: with a debounce one is canceled on almost every key.
        if (isCanceled(error)) { this.state = 'idle'; return }
        console.error('dblSelectSearch: could not search', error)
        this.results = []
        this.active = -1
        this.failure = !this.announceFailure(error)
        this.state = 'error'
    },

    // `depends-on`: as in the remote select, the VALUE of the other control is followed; when it changes what was chosen is out of
    // date (a medicine of another country): it is emptied, and the next search carries the new value.
    dependencyKey() { return JSON.stringify(this.dependencyValue()) },
    dependencyValue() {
        return config.dependsOn ? valueOfControlNamed(this.textBox?.form ?? document, config.dependsOn) : null
    },
    followTheParent() {
        if (!config.dependsOn) return
        this.parentKey = this.dependencyKey()
        this.waiting = this.dependencyValue() === ''
        this.$watch(() => this.dependencyKey(), () => this.parentChanged())
    },
    // The `change` of every control of the page reaches the window: only the one we depend on matters (a control without a model).
    onChange(event) {
        if (!config.dependsOn) return
        const isTheParent = [config.dependsOn, `${config.dependsOn}[]`].includes(event.target.name)
        if (isTheParent && event.target.form === this.textBox?.form) this.parentChanged()
    },
    parentChanged() {
        if (this.dependencyKey() === this.parentKey) return    // the same value twice is not a change
        this.parentKey = this.dependencyKey()
        this.waiting = this.dependencyValue() === ''
        this.cancelSearch()
        this.results = []
        this.close()
        if (this.search !== '' || String(this.chosen ?? '') !== '') {
            this.search = ''
            const box = this.textBox
            if (box) { this.choosing = true; box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); this.choosing = false }
            if (String(this.chosen ?? '') !== '') {
                this.shown = ''
                this.binding.write('')
                writeValue(this.$refs.value, '')
                this.$dispatch('dbl-select-changed', { name: config.name, value: '', row: null })
            }
        }
    },
    destroy() { clearTimeout(this.timer); this.controller?.abort() },
}))

// form.textarea with `max-length`: the number of characters typed (the "12/200" of the label).
// It lives in the label, BESIDE the textarea and not around it, so it cuts no scope of the caller. It finds the textarea in the box
// of the component. The count comes from the model of the textarea when it has an `x-model` (rule 3 of modelBinding.js: the model
// changes from outside, a "clear" button, with no `input` event; an edit form starts with text), and from the textarea otherwise.
const dblCharacterCounter = withConfig({ start: 0 }, (config) => ({
    typed: config.start,
    ready: false,   // false until the textarea has started: its x-model does not exist before that, and the effect must run again
    get textarea() { return this.$root.closest('[data-dbl-textarea-box]')?.querySelector('textarea') ?? null },
    init() {
        // What is typed reaches the textarea as `input` whether it has a model or not.
        this.textarea?.addEventListener('input', () => this.count())
        this.$nextTick(() => { this.ready = true })
    },
    // Run by the `x-effect` of the view. Reading the model here makes Alpine call it again when the model changes.
    count() {
        if (!this.ready || !this.textarea) return
        const model = modelBinding(modelOfElement(this.textarea))
        this.typed = String(model.current(this.textarea.value) ?? '').length
    },
}))

// form.select, native mode: announces `dbl-select-changed` { name, value } when its <select> changes. Its scope is a hidden element
// BESIDE the <select> (never around it, so the `x-ref` and data of the caller stay theirs); the window hears every `change`.
const dblSelectAnnouncer = withConfig({ name: '' }, (config) => ({
    get field() { return this.$root.parentElement.querySelector('select') },
    announce(event) {
        const field = this.field
        if (event.target !== field) return    // the `change` of any other control of the page
        this.$dispatch('dbl-select-changed', { name: config.name, value: field.multiple ? [...field.selectedOptions].map(option => option.value) : field.value })
    },
}))

const dblNavbar = () => ({
    open: false,
    toggle() { this.open = !this.open },
    close() { this.open = false },
})

// navigation.sidebar. Two behaviours, chosen once by `collapsible` (the pattern "strategy": the decision is taken here, not in
// every method):
//  - collapsible (the default): open from 1024px up, and there it remembers the last choice of the user in localStorage; below
//    1024px it is an overlay and always starts closed;
//  - pinned (`collapsible: false`): always open. The methods exist (the view and the window orders call them) and do nothing.
// Below 1024px (Tailwind `lg`) the bar is an overlay on the content, not a column: it always starts closed, ignores the saved
// choice and does not write it, so a phone never reopens it on the next page nor changes what the desktop remembers.
const isSidebarOverlay = () => window.innerWidth < 1024

const collapsibleSidebar = () => ({
    open: !isSidebarOverlay(),
    init() {
        if (isSidebarOverlay()) return
        const saved = readStored(localStorage, 'dbl_sidebar')
        if (saved !== null) this.open = saved === 'true'
    },
    toggle() {
        this.open = !this.open
        if (!isSidebarOverlay()) localStorage.setItem('dbl_sidebar', this.open)
    },
    close() { this.open = false },
})

const pinnedSidebar = () => ({
    open: true,
    init() {},
    toggle() {},
    close() {},
})

const dblSidebar = withConfig({ collapsible: true }, config => (config.collapsible ? collapsibleSidebar() : pinnedSidebar()))

const dblSidebarTree = () => ({
    expanded: {},
    toggle(key) { this.expanded[key] = !this.expanded[key] },
    isOpen(key) { return !!this.expanded[key] },
})

// ── Tipo 3: Alpine + server calls (through http.js: the injected client, else axios, else fetch) ─────────

// Pure helpers of dblSelectRemote (tested with `node --test tests/js/select-remote.test.mjs`).

/** Whatever we were given (nothing, one value, a list) -> list of texts, without the empty ones. */
const toTexts = value => [].concat(value ?? []).map(String).filter(text => text !== '')

/** The value a model gives to the select that depends on it: '' when empty, a list of texts, or a text. */
const valueOfModel = value => (isEmptyValue(value) ? '' : (Array.isArray(value) ? value.map(String) : String(value)))

/** The controls of `root` that send `name`: the control itself or, for a list, `name[]` (a `multiple` select, checkboxes of a group). */
const controlsNamed = (root, name) => [...root.querySelectorAll(`[name="${name}"], [name="${name}[]"]`)]

/** What one control would send, as a list of texts: a select gives its chosen options; a radio or a checkbox only if it is checked. */
function valuesSentBy(control) {
    if (control.matches('select')) return [...control.selectedOptions].map(option => option.value)
    const isUnchecked = ['radio', 'checkbox'].includes(control.type) && !control.checked
    return isUnchecked ? [] : [control.value]
}

/**
 * The value of the control called `name` in `root` (a form, or the document): the one the form would SEND for that name, or what
 * its model holds when it has one. Shared by every control that has a `depends-on` (the remote select and the searching one).
 */
function valueOfControlNamed(root, name) {
    const controls = controlsNamed(root, name)
    // A control with a model is followed through it (rule 3 of modelBinding.js): reading it inside Alpine's watch tracks it.
    const parentModel = controls.map(modelOfElement).find(Boolean)
    if (parentModel) return valueOfModel(modelBinding(parentModel).current())
    const sent = controls.flatMap(valuesSentBy)
    // A name that ends in `[]` sends a LIST; any other name sends one value: the last one when several controls send it
    // (hidden 0 + checked checkbox), as in a submitted form.
    const sendsAList = controls.some(control => control.name.endsWith('[]'))
    return sendsAList ? valueOfModel(sent.filter(text => text !== '')) : (sent[sent.length - 1] ?? '')
}

/** Query-string params that carry the value of the control we depend on, under that control's name. */
const dependencyParams = (name, value) => (name ? { [name]: value } : {})

/** The selected values that the options still offer. */
const stillOffered = (selected, options) => selected.filter(text => options.some(option => String(option.value) === text))

/**
 * Select whose options come from a URL (`<x-dbl::form.select load-url="...">`).
 * With `dependsOn` (the `name` of another control) it asks again each time that control changes,
 * sending its value as a param named like the control: `?country_code=ES`.
 */
const dblSelectRemote = withConfig({ name: '', loadUrl: '', multiple: false, value: null, dependsOn: '', disabled: false, params: {}, messages: {} }, (config) => ({
    options: [],
    loading: false,
    selected: toTexts(config.value),    // what is chosen now, as texts
    disabled: config.disabled,          // the `disabled` prop
    waiting: false,                     // true while the control we depend on is empty
    error: '',                          // message when the options could not be loaded ('' = all fine)
    latest: latestOnly(),               // only the newest request counts (see latestOnly in http.js)
    disabledByUs: false,                // true while the <select> is disabled because of `waiting` or `disabled`
    starting: null,                     // the first load of init() while it runs (null the rest of the time)
    loadedFor: null,                    // the value of the control we depend on for which the options were last asked (see followTheParent)

    // Alpine calls init() by itself when the component starts: load the options the first time.
    // A view published with 2.3 also has `x-init="init()"`, so Alpine calls it a second time while the first call is
    // still loading: that second call waits for the first one instead of asking the server again.
    // The first load only SHOWS the options: a value that they do not offer (a saved one the list no longer has) is kept, not erased
    // (rule 2 of modelBinding.js). Only a change of the control we depend on may empty it (see reload()).
    async init() {
        if (this.starting) return this.starting
        this.starting = this.loadAndShow()
        try { await this.starting } finally { this.starting = null }
        // The whole page has started by now (the model of this <select> and the one of the control we depend on exist).
        this.followTheModel()
        this.followTheParent()
    },

    // Rule 3 of modelBinding.js, for as long as we live: whenever the model of this <select> changes (a form that fills its
    // record after loading, a "clear" button), the control shows it. A value that the options do not offer is kept (rule 2).
    followTheModel() {
        modelBinding(modelOfElement(this.field)).observe(this.$watch.bind(this), value => {
            const shown = toTexts(value)
            if (JSON.stringify(shown) === JSON.stringify(this.selected)) return   // the user's own choice came back as the model
            this.selected = shown
            this.showOptions()
            if (!this.selected.length) this.field.value = ''   // nothing chosen: no option of the browser's own pick
        })
    },

    // `depends-on` follows the VALUE of the control we depend on, not its `change` event: when the user chooses, when the page
    // changes its model and when code does. If that control has a model, Alpine tells us; if it has none, the `change` event
    // of the user is the only notice there is (see onDependencyChange), and it comes here as well.
    // A change that happened while the first load was running is caught here too.
    followTheParent() {
        if (!config.dependsOn) return
        this.$watch(() => this.dependencyKey(), () => this.reloadIfTheParentChanged())
        this.reloadIfTheParentChanged()
    },

    // The same value twice is not a change: the `change` event and the model of the parent both announce one change.
    reloadIfTheParentChanged() {
        if (this.dependencyKey() !== this.loadedFor) return this.reload()
    },

    // The value of the control we depend on, as a text that can be compared (a list is written as JSON).
    dependencyKey() { return JSON.stringify(this.dependencyValue()) },

    // The <select> itself. It is NOT inside the element that carries our x-data but right before it, as its sibling
    // (see form/select.blade.php for why), so we look for it in the parent, which holds no other <select>.
    get field() { return this.$root.parentElement.querySelector('select') },

    // Value of the control we depend on (null if we depend on none), looked up by name (`country`, or `country[]` when it
    // sends a list) in our form or, if we are not in a form, in the whole page.
    // It is the value the form would SEND for that name: a group of radios counts only through the checked one
    // ('' if none is), and an unchecked checkbox sends nothing. `form.checkbox` and `form.toggle` write a hidden
    // `0` before the checkbox, so when the checkbox is unchecked the value is that 0.
    dependencyValue() {
        return config.dependsOn ? valueOfControlNamed(this.field.form ?? document, config.dependsOn) : null
    },

    // The window hears the `change` of every control of the page (our <select> is not inside our element, so its `change`
    // does not pass through us). The view listens with `capture`, so this runs before any listener of the user, which
    // may stop the event. Two controls matter to us: our own <select> and the one we depend on.
    onChange(event) {
        if (event.target === this.field) this.remember()
        else this.onDependencyChange(event)
    },

    // Every control of the page fires `change`: reload only for the one we depend on.
    onDependencyChange(event) {
        if (!config.dependsOn) return    // we depend on nothing: a control without a name must not match ''
        const isTheParent = [config.dependsOn, `${config.dependsOn}[]`].includes(event.target.name)
        if (isTheParent && event.target.form === this.field.form) this.reloadIfTheParentChanged()
    },

    // Keep the <select> in step with our state. Our element runs this from its `x-effect`, so it runs again
    // whenever `waiting`, `disabled` or `loading` change.
    // The <select> can also carry a `:disabled` of the user (it is passed through as an attribute). So we disable
    // it only when WE need it, and enable it again only if WE were the ones who disabled it: a select that the
    // user's `:disabled` keeps locked must not be unlocked just because the options finished loading.
    syncField() {
        const mustBeDisabled = this.waiting || this.disabled
        if (mustBeDisabled) {
            this.field.disabled = true
            this.disabledByUs = true
        } else if (this.disabledByUs) {
            this.field.disabled = false
            this.disabledByUs = false
        }
        // setAttribute and not the `ariaBusy` property: it works in every browser (the property is newer).
        this.field.setAttribute('aria-busy', String(this.loading))
    },

    // Remember what the user chose, to know later whether the new options still offer it,
    // and announce it like the other selects do: `dbl-select-changed` with { name, value }.
    remember() {
        const values = [...this.field.selectedOptions].map(option => option.value)
        this.selected = toTexts(values)
        this.$dispatch('dbl-select-changed', { name: config.name, value: config.multiple ? values : (values[0] ?? '') })
    },

    // The "Retry" button of the error message.
    retry() { return this.reload() },

    // The control we depend on changed (or the user pressed Retry): load the options again and drop from the selection
    // whatever they no longer offer, because a region of another country is out of date.
    async reload() {
        if (!await this.loadAndShow()) return          // a newer request took over
        const kept = stillOffered(this.selected, this.options)
        if (kept.length === this.selected.length) return   // everything chosen is still offered
        this.selected = kept
        this.showOptions()                             // without the option that was kept for the value that is gone
        if (!kept.length) this.field.value = ''        // nothing chosen: leave the select empty
        // Tell the others (a third select that depends on this one listens to this event).
        this.field.dispatchEvent(new Event('change', { bubbles: true }))
    },

    // Ask for the options and write them. Returns false if there is no usable answer (it failed, or a newer request took over).
    async loadAndShow() {
        this.loadedFor = this.dependencyKey()          // the options we are about to ask for are those of this value
        this.waiting = this.dependencyValue() === ''   // empty control: ask for nothing
        return this.loadOptions()
    },

    // Ask the server for the options. Returns false if there is no usable answer: it failed, or a newer request made it old.
    // (Named loadOptions and not fetch: `fetch` is the global function that http.js falls back to.)
    async loadOptions() {
        this.loading = true
        this.error = ''
        const params = { ...config.params, ...dependencyParams(config.dependsOn, this.dependencyValue()) }
        const outcome = await this.latest.run(async () => {
            if (this.waiting) return []
            const { data } = await http({ url: config.loadUrl, params })
            return answerShapes.selectOptions(data, config.loadUrl)
        })
        // A newer request took over: it owns `loading`, `options` and `error`. This one leaves no trace.
        if (outcome.stale) return false

        this.loading = false
        if (outcome.error) {
            // No answer: show no options (better than the ones of the previous value) and leave what was chosen as it is.
            // The user sees a translated message with a retry button; the technical detail goes to the console.
            this.options = []
            this.showOptions()
            this.error = messageOf(config, 'loadFailed', 'Could not load the options')
            console.error('dblSelectRemote: could not load the options', outcome.error)
            return false
        }
        this.options = outcome.value
        this.takeModel()
        this.showOptions()
        return true
    },

    // `x-model` on the <select>: Alpine applies the model to a <select> when the MODEL changes, not when <option>s
    // appear. So the first application, which ran before our options existed, found none and chose nothing, and nobody
    // applies it again once they arrive. So at every load the choice is decided by the shared rule of modelBinding.js:
    // a model that holds something wins; an empty one (null, '' or an empty list: an edit form) receives the `value` of the view.
    takeModel() {
        const binding = modelBinding(modelOfElement(this.field))
        const valueOfTheView = config.multiple ? [...this.selected] : this.selected[0]
        this.selected = toTexts(binding.reconcile(valueOfTheView))
    },

    // Write `options` as <option>s of the <select>, marking the ones in `selected`.
    // They are written by hand and not with a `<template x-for>` because the <select> is outside our x-data (a
    // template inside it could not see `options`). `data-loaded` marks them, to remove them before writing again;
    // the placeholder is left alone.
    // A chosen value that the options do not offer is KEPT (rule 2 of modelBinding.js), or the browser would pick the first
    // option in its place: the option the server wrote for it (`data-initial`, with its label) stays, or one with the value as its
    // label is made. Every other option of the server is removed: from now on the options come from `options`.
    showOptions() {
        const field = this.field
        const offered = this.options.map(option => String(option.value))
        const missing = this.selected.filter(text => !offered.includes(text))

        field.querySelectorAll('option[data-loaded]').forEach(option => option.remove())
        const keptFromServer = []
        field.querySelectorAll('option[data-initial]').forEach(option => {
            if (missing.includes(option.value)) keptFromServer.push(option.value)
            else option.remove()
        })

        const toWrite = [
            ...this.options,
            ...missing.filter(text => !keptFromServer.includes(text)).map(text => ({ value: text, label: text })),
        ]
        for (const { value, label } of toWrite) {
            const option = field.ownerDocument.createElement('option')
            option.value = value
            option.textContent = label
            // `defaultSelected` writes the `selected` attribute too, so resetting the form goes back to this choice.
            option.selected = option.defaultSelected = this.selected.includes(String(value))
            option.setAttribute('data-loaded', '')
            field.append(option)
        }
        // The options kept from the server are selected too (they were written selected, but a new choice may have changed that).
        field.querySelectorAll('option[data-initial]').forEach(option => { option.selected = true })
    },
}))

const dblResourceDetails = withConfig({ loadUrl: '', fields: [], messages: {} }, (config) => ({
    resource: null, loading: true, error: null,
    latest: latestOnly(),   // refresh() while a load is running: only the newest answer counts
    get displayData() {
        if (!this.resource) return {}
        if (config.fields.length) return Object.fromEntries(config.fields.map(k => [k, this.resource[k]]))
        return this.resource
    },
    async init() { await this.load() },
    async load() {
        this.loading = true; this.error = null
        const outcome = await this.latest.run(async () => {
            const { data } = await http({ url: config.loadUrl })
            return answerShapes.resource(data, config.loadUrl)
        })
        if (outcome.stale) return    // a newer load() took over

        this.loading = false
        if (outcome.error) {
            this.error = outcome.error.response?.data?.message ?? messageOf(config, 'loadFailed', 'Error loading resource')
            console.error('dblResourceDetails: could not load the resource', outcome.error)
        } else {
            this.resource = outcome.value
        }
    },
    refresh() { return this.load() },
}))

const dblTabsLazy = withConfig({ active: 0, tabs: [], messages: {} }, (config) => {
    // One "latest only" per tab: a retry of a tab discards its own old answer, and tabs never discard each other's.
    const latestByTab = {}
    const latestOf = index => (latestByTab[index] ??= latestOnly())

    return {
        active: config.active,
        tabs: config.tabs,
        contents: {},
        loading: {},
        errors: {},        // tab index -> message, for the tabs whose content could not be loaded
        async init() { if (this.tabs[this.active]?.loadUrl) await this._load(this.active) },
        async select(index) {
            this.active = index
            // Not yet loaded and not being loaded now (a click on a tab whose request is still running asks nothing new).
            if (!(index in this.contents) && !this.loading[index] && this.tabs[index]?.loadUrl) await this._load(index)
        },
        async _load(index) {
            this.loading = { ...this.loading, [index]: true }
            this.errors = { ...this.errors, [index]: '' }
            const outcome = await latestOf(index).run(async () => (await http({ url: this.tabs[index].loadUrl, answer: 'html' })).data)
            if (outcome.stale) return    // a newer load of this tab took over

            this.loading = { ...this.loading, [index]: false }
            if (outcome.error) {
                // A translated message and a retry button in the tab; the technical detail goes to the console.
                this.errors = { ...this.errors, [index]: messageOf(config, 'loadFailed', 'Could not load the content') }
                console.error('dblTabsLazy: could not load the tab', outcome.error)
            } else {
                this.contents = { ...this.contents, [index]: outcome.value }
            }
        },
        retry(index) { return this._load(index) },
        isActive(i) { return this.active === i },
        isLoading(i) { return !!this.loading[i] },
        hasError(i) { return !!this.errors[i] },
    }
})

const dblSpreadsheetImport = withConfig({ uploadUrl: '', accept: '', chunkSize: 0, messages: {} }, (config) => ({
    // step: 'upload' (choose the file) → 'confirm' (name and size) → 'importing' → 'done' | 'error'
    file: null, step: 'upload',
    progress: 0, loading: false, error: null, result: null,
    // The browser does not read the file (an .xlsx needs a library to be opened), so there is no preview of its rows.
    handleFile(event) {
        const file = event.target.files[0]
        // The <input type=file> keeps its value: choosing the SAME path again (the file fixed on disk after an error, or after
        // "Cancel") would fire no `change`. So it is emptied once the file is taken (the File object stays valid).
        event.target.value = ''
        this.receive(file)
    },
    // A file DROPPED on the zone does not go through the filter of the file dialog (`accept` of the <input>).
    handleDrop(event) {
        this.receive(event.dataTransfer.files[0])
    },
    // Both ways in end here: the dialog may offer "All files" and let a .png through, so `accept` is checked in both.
    receive(file) {
        if (file && !this.accepts(file)) {
            this.refusal = messageOf(config, 'wrongType', 'This file type is not accepted')
            return
        }
        this.choose(file)
    },
    refusal: '',   // the message when the dropped file is not of an accepted type ('' = none)
    choose(file) {
        if (!file) return
        this.refusal = ''
        this.file = file
        this.step = 'confirm'
    },
    // Does the file match `accept` (a list like ".xlsx,.csv,text/csv,image/*")? Without `accept`, anything goes.
    accepts(file) {
        const wanted = String(config.accept).split(',').map(token => token.trim().toLowerCase()).filter(Boolean)
        if (wanted.length === 0) return true
        const name = String(file.name ?? '').toLowerCase()
        const type = String(file.type ?? '').toLowerCase()
        return wanted.some(token => {
            if (token.startsWith('.')) return name.endsWith(token)                       // an extension
            if (token.endsWith('/*')) return type.startsWith(token.slice(0, -1))        // a family: image/*
            return type === token                                                       // an exact type
        })
    },
    // "12 KB" / "1.4 MB": what the confirmation step shows next to the name.
    get fileSizeText() {
        const bytes = this.file?.size ?? 0
        return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
    },
    async upload() {
        this.loading = true; this.error = null; this.progress = 0; this.step = 'importing'
        const form = new FormData()
        form.append('file', this.file)
        if (config.chunkSize) form.append('chunk_size', config.chunkSize)
        try {
            const { data } = await http({
                method: 'post',
                url: config.uploadUrl,
                data: form,
                headers: { 'Content-Type': 'multipart/form-data' },
                onUploadProgress: e => { this.progress = e.total ? Math.round(e.loaded * 100 / e.total) : 50 },
            })
            this.result = answerShapes.importResult(data, config.uploadUrl); this.step = 'done'
        } catch (e) {
            if (wasCanceled(e)) return    // the request that took over owns `loading` and the step
            this.error = e.response?.data?.message ?? messageOf(config, 'uploadFailed', 'Upload failed'); this.step = 'error'
        }
        this.loading = false
    },
}))

const dblDataTable = withConfig({ loadUrl: '', params: {}, messages: {} }, (config) => ({
    rows: [], meta: {}, loading: true,
    pager: { previous: null, next: null },   // where the arrows lead to: `{ page }`, `{ cursor }` or null (see pagerOf in http.js)
    error: '',          // message when the rows could not be loaded ('' = all fine)
    latest: latestOnly(),   // only the newest load() counts (see latestOnly in http.js)
    page: 1, cursor: null, search: '', sort: null, direction: 'asc',   // `cursor` only has a value in a table that answers cursorPaginate()
    // Reactive state, not just the closed-over config: the filter listeners in the Blade template
    // (applyFilters / clearFilters below) change `params`, which must exist in the Alpine data scope.
    // Reading config.params directly meant those handlers threw a ReferenceError and the filter
    // bar silently did nothing.
    params: { ...config.params },
    filterKeys: [],     // the params that came from a filter bar, so that changing or clearing the filters removes them
    async init() { await this.load() },
    async load() {
        this.loading = true
        this.error = ''
        const outcome = await this.latest.run(async () => {
            const { data } = await http({ url: config.loadUrl, params: this.queryState() })
            return answerShapes.tableRows(data, config.loadUrl)
        })
        if (outcome.stale) return    // a newer load() took over: it owns the rows and the spinner

        this.loading = false         // the newest load() always ends the loading: the spinner never stays on forever
        if (outcome.error) {
            // Empty the table (rows of another search or page would mislead) and offer a retry; the detail goes to the console.
            this.rows = []
            this.meta = {}
            this.pager = { previous: null, next: null }
            this.error = messageOf(config, 'loadFailed', 'Could not load the data')
            console.error('dblDataTable: could not load the rows', outcome.error)
        } else {
            this.rows = outcome.value.rows
            this.meta = outcome.value.meta
            this.pager = outcome.value.pager
        }
    },
    // Everything the table is currently showing: page, search, sort and any filters. The one
    // place that decides what "current state" means, shared by load() and stateUrl().
    queryState() {
        return { page: this.page, cursor: this.cursor, search: this.search, sort: this.sort, direction: this.direction, ...this.params }
    },
    // Same state as a query string on top of `base`, for toolbar links. Deliberately format
    // agnostic: this component knows nothing about spreadsheets, CSV or PDF — it hands the
    // current state to a URL and that URL decides what to produce.
    stateUrl(base) {
        const filled = Object.entries(this.queryState()).filter(([, value]) => value !== null && value !== undefined && value !== '')
        // Same joiner and same list format as the request of load(), so the export gets what the table asked for.
        return joinUrl(base, Object.fromEntries(filled))
    },
    // The filter panel (form.filters) says which filters are on: they replace the ones it
    // sent before, and the table goes back to page 1. '', null and false mean "no filter".
    applyFilters(filters = {}) {
        this.dropFilters()
        const active = Object.entries(filters ?? {}).filter(([, value]) => value !== '' && value !== null && value !== undefined && value !== false)
        Object.assign(this.params, Object.fromEntries(active))
        this.filterKeys = active.map(([key]) => key)
        this.backToFirstPage()
        return this.load()
    },
    // The filter panel was cleared.
    clearFilters() {
        this.dropFilters()
        this.backToFirstPage()
        return this.load()
    },
    // Remove the params the filters added. If one had the name of a fixed param (the `params` prop),
    // that fixed value comes back instead of disappearing.
    dropFilters() {
        const fixed = config.params
        for (const key of this.filterKeys) {
            if (key in fixed) this.params[key] = fixed[key]
            else delete this.params[key]
        }
        this.filterKeys = []
    },
    sortBy(col) {
        if (this.sort === col) this.direction = this.direction === 'asc' ? 'desc' : 'asc'
        else { this.sort = col; this.direction = 'asc' }
        this.backToFirstPage(); this.load()
    },
    // A new search, sort or filter starts again from the first page (and, with cursors, from no cursor).
    backToFirstPage() { this.page = 1; this.cursor = null },
    // The arrows and the numbers: `target` is `{ page }` or `{ cursor }`, as `pagerOf` gives it.
    turnTo(target) { this.page = target.page ?? 1; this.cursor = target.cursor ?? null; this.load() },
}))

const dblAutoForm = withConfig({ submitUrl: '', method: 'POST', values: {}, onSuccess: null, messages: {} }, (config) => ({
    values: config.values,
    errors: {},
    globalError: '',
    success: false,
    loading: false,
    async submit() {
        this.loading = true; this.errors = {}; this.globalError = ''; this.success = false
        try {
            // A redirect or an HTML answer is not a success (an expired session, or an empty `submit-url` that posts to the
            // current page): http.js fails them as a contract error, and "Saved!" is never shown. A 204 is accepted.
            const { data: answer } = await http({ method: config.method, url: config.submitUrl, data: this.values, answer: 'json-or-empty' })
            const data = answerShapes.formAnswer(answer, config.submitUrl)
            this.success = true
            if (data.redirect) window.location.href = data.redirect
            else if (config.onSuccess) config.onSuccess(data)
        } catch (e) {
            if (wasCanceled(e)) return    // the request that took over owns `loading` and the errors
            if (e.response?.status === 422) {
                this.errors = e.response.data.errors ?? {}
            } else {
                this.globalError = e.response?.data?.message ?? messageOf(config, 'failed', e.message ?? 'An error occurred')
                console.error('dblAutoForm: the form could not be sent', e)
            }
        }
        this.loading = false
    },
    hasError(field) { return !!this.errors[field] },
    firstError(field) { return this.errors[field]?.[0] ?? '' },
    reset() { this.errors = {}; this.globalError = ''; this.success = false },
}), { optional: ['onSuccess'] })

const dblWizard = withConfig({ submitUrl: '', method: 'POST', values: {}, userId: 'guest', formId: 'wizard', schemaVersion: 1, onSuccess: null, messages: {} }, (config) => {
    const key = `dbl_wizard_${config.userId}_${config.formId}_v${config.schemaVersion}`
    return {
        // The values the Blade gives (`config.values`, those of all the steps) are the starting point of the form...
        step: 0, data: { ...config.values }, errors: {}, globalError: '', loading: false,
        init() {
            const saved = readStored(localStorage, key)
            // ...and the progress saved for this same wizard goes on top of them: what the user typed is not lost.
            if (saved) { try { const p = JSON.parse(saved); this.step = p.step ?? 0; this.data = { ...this.data, ...p.data } } catch {} }
        },
        save() { localStorage.setItem(key, JSON.stringify({ step: this.step, data: this.data })) },
        clear() { localStorage.removeItem(key) },
        next() { this.step++; this.errors = {}; this.save() },
        prev() { if (this.step > 0) { this.step--; this.errors = {}; this.save() } },
        async submit() {
            this.loading = true; this.errors = {}; this.globalError = ''
            try {
                // A redirect or an HTML answer (the login page) is a failure: the saved progress must stay.
                const { data: answer } = await http({ method: config.method, url: config.submitUrl, data: this.data, answer: 'json-or-empty' })
                const data = answerShapes.formAnswer(answer, config.submitUrl)
                this.clear()
                if (data.redirect) window.location.href = data.redirect
                else if (config.onSuccess) config.onSuccess(data)
            } catch (e) {
                if (wasCanceled(e)) return    // the request that took over owns `loading` and the errors
                if (e.response?.status === 422) {
                    this.errors = e.response.data.errors ?? {}
                } else {
                    this.globalError = e.response?.data?.message ?? messageOf(config, 'failed', e.message ?? 'An error occurred')
                    console.error('dblWizard: the form could not be sent', e)
                }
            }
            this.loading = false
        },
    }
}, { optional: ['onSuccess'] })

const dblKvEditor = withConfig({ rows: [] }, (config) => ({
    rows: config.rows.map((r, i) => ({ ...r, id: i })),

    init() {
        if (this.rows.length === 0) this.addRow()
        // The field of the view shows `toJson()`; any change of the rows is announced as a change of that field (modelBinding.js).
        announceWhenItChanges(this, () => this.toJson(), () => this.$refs.field)
    },

    addRow() {
        this.rows.push({ id: Date.now() + Math.random(), key: '', value: '', type: 'number', dirty: false })
    },

    inferType(val) {
        const s = String(val).trim()
        if (s === 'true' || s === 'false') return 'bool'
        if (s !== '' && !isNaN(Number(s))) return 'number'
        return 'string'
    },

    onValueInput(row) {
        if (!row.dirty) row.type = this.inferType(row.value)
    },

    onTypeChange(row) {
        row.dirty = true
        if (row.type === 'bool' && row.value !== 'true' && row.value !== 'false') row.value = 'false'
    },

    castValue(row) {
        const s = String(row.value).trim()
        switch (row.type) {
            case 'number': return s === '' ? 0 : Number(s)
            case 'bool':   return s === 'true'
            case 'object': try { return JSON.parse(s) } catch { return {} }
            default:       return s
        }
    },

    toJson() {
        const obj = {}
        for (const row of this.rows) {
            const k = String(row.key).trim()
            if (k) obj[k] = this.castValue(row)
        }
        return JSON.stringify(obj)
    },
}))

const dblListEditor = withConfig({ items: [] }, (config) => ({
    items: config.items,
    draft: '',

    init() {
        // The field of the view shows `toJson()`; any change of the items is announced as a change of that field (modelBinding.js).
        announceWhenItChanges(this, () => this.toJson(), () => this.$refs.field)
    },

    add() {
        const v = this.draft.trim()
        if (v && !this.items.includes(v)) this.items.push(v)
        this.draft = ''
    },

    remove(i) { this.items.splice(i, 1) },

    onKeydown(e) {
        if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); this.add() }
        if (e.key === 'Backspace' && this.draft === '' && this.items.length > 0) this.items.pop()
    },

    toJson() { return JSON.stringify(this.items) },
}))

// ── Registration ───────────────────────────────────────────────────────────

const _all = {
    dblModal, dblToast, dblToastSingle, dblTabs, dblSteps, dblCarousel, dblTextRotate, dblRepeater, dblSelectSearch,
    dblNavbar, dblSidebar, dblSidebarTree, dblCharacterCounter, dblSelectAnnouncer,
    dblDataTable, dblAutoForm, dblWizard,
    dblSelectRemote, dblResourceDetails, dblTabsLazy, dblSpreadsheetImport,
    dblKvEditor, dblListEditor,
}

function _register(Alpine) {
    for (const [name, fn] of Object.entries(_all)) Alpine.data(name, fn)
}

/**
 * Optional: hand the components the HTTP client of the app, before `Alpine.start()`.
 *     registerDaisyBlade(Alpine, { axios })
 * Without it they use `window.axios` and, if there is none, `fetch`.
 */
function registerDaisyBlade(Alpine, deps = {}) {
    injectedDeps = deps
    _register(Alpine)
}

if (typeof window !== 'undefined') {
    Object.assign(window, _all)

    // Alpine already started (script loaded late)
    if (window.Alpine) _register(window.Alpine)

    // Standard path: register before Alpine starts
    document.addEventListener('alpine:init', () => _register(window.Alpine))
}

// ESM export for Vite / import
export {
    registerDaisyBlade,
    dblModal, dblToast, dblToastSingle, dblTabs, dblSteps, dblCarousel, dblTextRotate, dblRepeater, dblSelectSearch,
    dblNavbar, dblSidebar, dblSidebarTree, dblCharacterCounter, dblSelectAnnouncer,
    dblDataTable, dblAutoForm, dblWizard,
    dblSelectRemote, dblResourceDetails, dblTabsLazy, dblSpreadsheetImport,
    dblKvEditor, dblListEditor,
    toTexts, dependencyParams, stillOffered, readStored, searchParams, mayHaveMore,
}
