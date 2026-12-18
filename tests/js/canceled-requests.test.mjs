import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { dblAutoForm, dblWizard, dblSpreadsheetImport } from '../../resources/js/daisyblade.js'
import { dblUpload } from '../../resources/js/components/upload.js'
import { dblMap } from '../../resources/js/components/map.js'

// A request that an interceptor or an AbortController cancels (axios: code ERR_CANCELED) is not a failure: no error is shown,
// and `loading` is left to the request that took over (the first one is still in flight).

const canceled = () => Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' })

function pageWhere(fail) {
    globalThis.location = { href: 'https://app.test/', origin: 'https://app.test' }
    globalThis.window = {
        axios: { post: async () => { throw fail }, delete: async () => { throw fail }, request: async () => { throw fail }, isCancel: e => e?.code === 'ERR_CANCELED' },
        location: { href: '' }, confirm: () => true,
    }
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
}

const errors = []
const realConsoleError = console.error
beforeEach(() => { errors.length = 0; console.error = (...a) => errors.push(a) })
afterEach(() => { console.error = realConsoleError; delete globalThis.window; delete globalThis.location; delete globalThis.localStorage })

test('auto-form: a canceled submit shows no error and leaves loading to the request in flight', async () => {
    pageWhere(canceled())
    const form = dblAutoForm({ submitUrl: '/save', values: {}, messages: { failed: 'Fallo' } })
    await form.submit()
    assert.equal(form.globalError, '')
    assert.equal(form.loading, true)
    assert.deepEqual(errors, [])
})

test('auto-form: a real failure still shows the error and stops loading', async () => {
    pageWhere(new Error('boom'))
    const form = dblAutoForm({ submitUrl: '/save', values: {}, messages: { failed: 'Fallo' } })
    await form.submit()
    assert.equal(form.globalError, 'Fallo')
    assert.equal(form.loading, false)
})

test('wizard: a canceled submit shows no error and leaves loading to the request in flight', async () => {
    pageWhere(canceled())
    const wizard = dblWizard({ submitUrl: '/save', values: {}, messages: { failed: 'Fallo' } })
    await wizard.submit()
    assert.equal(wizard.globalError, '')
    assert.equal(wizard.loading, true)
})

test('spreadsheet import: a canceled upload shows no error and keeps the importing step', async () => {
    pageWhere(canceled())
    const importer = dblSpreadsheetImport({ uploadUrl: '/import', messages: { uploadFailed: 'Mal' } })
    importer.file = new Blob(['a'])
    await importer.upload()
    assert.equal(importer.error, null)
    assert.equal(importer.step, 'importing')
    assert.equal(importer.loading, true)
})

test('spreadsheet import: a real failure still shows the error', async () => {
    pageWhere(new Error('boom'))
    const importer = dblSpreadsheetImport({ uploadUrl: '/import', messages: { uploadFailed: 'Mal' } })
    importer.file = new Blob(['a'])
    await importer.upload()
    assert.equal(importer.error, 'Mal')
    assert.equal(importer.loading, false)
})

test('upload: a canceled delete or reorder shows and announces nothing', async () => {
    pageWhere(canceled())
    const announced = []
    const upload = Object.assign(dblUpload({ uploadUrl: '/u', deleteUrl: '/u/{id}', reorderUrl: '/u/order', multiple: true, messages: {} }), {
        $dispatch() {}, $watch() {}, $nextTick: fn => fn(), $root: {}, $refs: {},
    })
    upload.announce = text => announced.push(text)
    const a = upload.makeItem({ id: 1, name: 'a', status: 'done' })
    const b = upload.makeItem({ id: 2, name: 'b', status: 'done' })
    upload.items = [a, b]

    await upload.remove(a)
    assert.equal(a.error ?? '', '')
    assert.ok(upload.items.includes(a), 'a canceled delete does not remove the row')

    announced.length = 0
    await upload.move(b, -1)
    assert.ok(!announced.some(t => /reorder|failed/i.test(String(t))))
})

test('map: a canceled address search is not a search failure', async () => {
    pageWhere(canceled())
    const map = dblMap({ geocodeUrl: '/geocode', labels: { search_failed: 'Búsqueda fallida' } })
    map.query = 'madrid'
    await map.search()
    assert.equal(map.error, '')
})
