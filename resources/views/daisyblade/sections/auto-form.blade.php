{{--
    Tipo 3: schema-driven form with Alpine; the submit goes through the HTTP client of http.js.

    @prop fields      — [ 'key' => ['type'=>'text', 'label'=>'...', 'cols'=>'col-span-6', ...] ]
    @prop values      — initial values object (JSON serializable)
    @prop submitUrl   — endpoint that receives the values (required in 'alpine' mode; the <form action> in 'form' mode)
    @prop method      — 'POST'|'PUT'|'PATCH'|'DELETE' (default POST)
    @prop mode        — 'alpine' (JSON submit, default) | 'form' (standard HTML POST)
                        A field of type 'file' needs 'form': the Alpine mode submits JSON, which carries no bytes.
    @prop submitLabel — button label
    @prop resetLabel  — optional reset button label
    @prop successMsg  — inline success message shown after the submit
    @prop redirect    — redirect URL on success (overrides successMsg if server returns data.redirect)

    Server must return JSON (an empty body is fine; a text answer such as the login page counts as a failure):
      success: { redirect?: string, message?: string }
      error:   422 with { errors: { field: ['msg'] } }
--}}
@props([
    'fields'       => [],
    'values'       => [],
    'submitUrl'    => '',
    'method'       => 'POST',
    'mode'         => 'alpine',
    'submitLabel'  => '',
    'resetLabel'   => '',
    'successMsg'   => '',
    'label'        => '',
    'formClass'    => '',
])

@php
// The URL is what the Alpine mode submits to. In `form` mode it is the <form action>, where an empty one is a valid choice (the same page).
if ($mode === 'alpine') {
    \Edumicro\DaisyBlade\Support\RequiredUrl::check('sections.auto-form', 'submit-url', $submitUrl, 'action');
}

// A form that holds a file field has to say so in its enctype, or the browser posts the name of the file and not its
// bytes, and nothing reports it: the field is drawn, the upload is silently lost. It is read from the schema and not
// asked of the caller, because a caller that already declared the field cannot be made to remember a second flag.
$carriesAFile = false;
foreach ($fields as $field) {
    if (($field['type'] ?? 'text') === 'file') {
        $carriesAFile = true;
        break;
    }
}

// (object) y no $values a secas: en PHP un array asociativo VACIO se serializa
// como [] —un array JS—, no como {}. x-model escribe values.email sin protestar,
// pero JSON.stringify descarta las propiedades con nombre de un array y axios manda
// [] al servidor: el formulario se envia vacio y el fallo se ve como un 422 de
// "campo obligatorio". Afecta a todo formulario sin valores iniciales, es decir a
// todos los de alta.
// Where each field starts: the `default` of the field, and over it the `values` of the caller (as in form.fields).
// In `alpine` mode the controls read their value from this object, so a default that is not here never shows.
$defaults = [];
foreach ($fields as $fieldKey => $field) {
    if (array_key_exists('default', $field)) {
        $defaults[$fieldKey] = $field['default'];
    }
}

// The `values` go over the defaults, except a `null`: it does not cancel the default of the field (form.fields reads `$values[$key] ?? default`).
$startValues = $defaults;
foreach ($values as $valueKey => $value) {
    if ($value !== null || ! array_key_exists($valueKey, $defaults)) {
        $startValues[$valueKey] = $value;
    }
}

$config = [
    'submitUrl' => $submitUrl,
    'method'    => strtoupper($method),
    'values'    => (object) $startValues,
    'messages'  => ['failed' => __('An error occurred')],
];
@endphp

@if($mode === 'alpine')
{{-- The root is the caller's element; the scope of the component is the element inside it. --}}
    <div {{ $attributes }}>
    <div x-data="dblAutoForm(@js($config))">
            @if($label)
                <h3 class="text-lg font-semibold mb-4">{{ $label }}</h3>
            @endif

            {{-- Success banner --}}
            @if($successMsg)
                <div x-show="success" x-cloak class="alert alert-success mb-4">
                    <x-heroicon-o-check-circle class="w-5 h-5" />
                    <span>{{ $successMsg }}</span>
                </div>
            @endif

            {{-- Global error --}}
            <div x-show="globalError" x-cloak class="alert alert-error mb-4">
                <x-heroicon-o-x-circle class="w-5 h-5" />
                <span x-text="globalError"></span>
            </div>

            <form @submit.prevent="submit" class="{{ $formClass }}">
                <div class="grid grid-cols-12 gap-4">
                    <x-dbl::form.fields :fields="$fields" mode="alpine" alpine-data="values" alpine-errors="errors" />
                </div>

                {{ $slot }}

                <div class="flex items-center gap-3 mt-6">
                    <button
                        type="submit"
                        :disabled="loading"
                        class="btn btn-primary"
                    >
                        <span x-show="loading" class="loading loading-spinner loading-sm" x-cloak></span>
                        {{ $submitLabel ?: __('Save') }}
                    </button>

                    @if($resetLabel)
                        <button type="reset" class="btn btn-ghost">{{ $resetLabel }}</button>
                    @endif
                </div>
            </form>
    </div>
</div>
@else
    {{-- Standard HTML form mode --}}
    <div {{ $attributes }}>
        @if($label)
            <h3 class="text-lg font-semibold mb-4">{{ $label }}</h3>
        @endif

        <form
            action="{{ $submitUrl }}"
            method="{{ in_array(strtoupper($method), ['GET','POST']) ? strtoupper($method) : 'POST' }}"
            @if($carriesAFile) enctype="multipart/form-data" @endif
            class="{{ $formClass }}"
        >
            @csrf
            @if(!in_array(strtoupper($method), ['GET','POST']))
                {{-- Not `@method($method)`: it writes the field without escaping the method, which the caller chooses. --}}
                <input type="hidden" name="_method" value="{{ strtoupper($method) }}">
            @endif

            <div class="grid grid-cols-12 gap-4">
                <x-dbl::form.fields :fields="$fields" mode="form" :values="$values" />
            </div>

            {{ $slot }}

            <div class="flex items-center gap-3 mt-6">
                <button type="submit" class="btn btn-primary">
                    {{ $submitLabel ?: __('Save') }}
                </button>
                @if($resetLabel)
                    <button type="reset" class="btn btn-ghost">{{ $resetLabel }}</button>
                @endif
            </div>
        </form>
    </div>
@endif
