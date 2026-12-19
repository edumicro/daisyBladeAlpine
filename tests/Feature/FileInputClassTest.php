<?php

use Illuminate\Support\Facades\Blade;

/** form.input type="file": daisyUI's `file-input` component, not `input`. */
it('input type=file: paints file-input and not input', function () {
    $html = Blade::render('<x-dbl::form.input type="file" name="doc" />');

    expect($html)->toContain('file-input w-full file-input-md')
        ->and($html)->not->toMatch('/class="[^"]*(?<![-\w])input[ "]/');
});

it('input type=file: size and color map to file-input-*', function (string $size) {
    $html = Blade::render('<x-dbl::form.input type="file" name="doc" size="'.$size.'" color="primary" />');

    expect($html)->toContain("file-input-$size")->toContain('file-input-primary')
        ->and($html)->not->toMatch('/(?<![-\w])input-(primary|'.$size.')/');
})->with(['xs', 'sm', 'md', 'lg', 'xl']);

it('input type=file: every color has its file-input variant', function (string $color) {
    expect(Blade::render('<x-dbl::form.input type="file" name="doc" color="'.$color.'" />'))->toContain("file-input-$color");
})->with(['primary', 'secondary', 'accent', 'neutral', 'info', 'success', 'warning', 'error']);

it('input type=file: the error uses file-input-error and multiple, accept and type pass through', function () {
    $html = Blade::render('<x-dbl::form.input type="file" name="doc" error="Bad file" multiple accept="image/*,.pdf" />');

    expect($html)->toContain('file-input-error')
        ->and($html)->toContain('type="file"')->toContain('multiple')->toContain('accept="image/*,.pdf"')->toContain('name="doc"')
        ->and($html)->toContain('Bad file');
});

it('input type=text: keeps input classes and gains color', function () {
    $plain = Blade::render('<x-dbl::form.input name="n" />');
    $colored = Blade::render('<x-dbl::form.input name="n" size="sm" color="success" />');

    expect($plain)->toContain('input w-full input-md')->not->toContain('file-input')
        ->and($colored)->toContain('input-sm')->toContain('input-success')->not->toContain('file-input');
});
