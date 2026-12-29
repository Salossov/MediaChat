"""Exercise the production timeline offline with generated animated media."""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

from playwright.sync_api import Page, sync_playwright


root = Path(__file__).resolve().parent
html = root.parent / 'build' / 'MediaChat.html'
artifacts = root.parent / 'build'

inspect_animation = """async img => {
  const blob = await (await fetch(img.src)).blob()
  const decoder = new ImageDecoder({type:blob.type.replace('apng','png'),data:await blob.arrayBuffer()})
  await decoder.tracks.ready
  const frames = decoder.tracks.selectedTrack.frameCount
  const first = await decoder.decode({frameIndex:0})
  const last = await decoder.decode({frameIndex:frames-1})
  const result = {
    frames,
    width:last.image.displayWidth,
    height:last.image.displayHeight,
    duration:last.image.timestamp + last.image.duration,
  }
  first.image.close()
  last.image.close()
  decoder.close()
  return result
}"""


def make_sources(folder: Path) -> tuple[Path, Path]:
    mp4 = folder / 'timeline.mp4'
    webp = folder / 'timeline.webp'
    run([
        'ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=480x270:rate=24:duration=3', '-an', '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p', str(mp4),
    ], check=True)
    run([
        'ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=360x200:rate=12:duration=2.5', '-an', '-c:v',
        'libwebp_anim', '-loop', '0', '-lossless', '0', '-q:v', '70', str(webp),
    ], check=True)
    return mp4, webp


def load_media(page: Page, path: Path) -> None:
    page.set_input_files('input[type=file]', path)
    page.locator('.editor-timeline').wait_for()
    page.wait_for_function("""() => {
      const canvas = document.querySelector('.tl-strip')
      return canvas && canvas.width > 0 && canvas.height > 0 &&
        !document.querySelector('.tl-track')?.classList.contains('loading')
    }""")
    page.wait_for_function("""() => {
      const canvas = document.querySelector('.tl-strip')
      if (!canvas || canvas.width < 2) return false
      const ctx = canvas.getContext('2d')
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let nonTransparent = 0
      let different = false
      let first = null
      const stride = Math.max(1, Math.floor(canvas.width / 12))
      for (let x = 0; x < canvas.width; x += stride) {
        const i = ((Math.floor(canvas.height / 2) * canvas.width) + x) * 4
        const pixel = `${data[i]},${data[i + 1]},${data[i + 2]},${data[i + 3]}`
        if (data[i + 3] > 0) nonTransparent++
        if (first === null) first = pixel
        else if (pixel !== first) different = true
      }
      return nonTransparent >= 2 && different
    }""")


def value(page: Page, label: str) -> float:
    return float(page.get_by_role('slider', name=label).get_attribute('aria-valuenow'))


def test_timeline(page: Page, folder: Path) -> None:
    errors: list[str] = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('console', lambda message: errors.append(message.text) if message.type == 'error' else None)
    page.on('request', lambda request: errors.append(f'Network request: {request.url}')
            if request.url.startswith(('http:', 'https:')) else None)
    page.context.set_offline(True)
    page.goto(html.as_uri())
    page.locator('[data-action="convert"]').click()
    page.locator('[data-action="sticker-mode"]').click()
    mp4, animated_webp = make_sources(folder)
    load_media(page, mp4)

    timeline = page.locator('.editor-timeline')
    assert timeline.count() == 1
    assert page.locator('.workbench input[type="range"]').count() == 0
    assert timeline.locator('.tl-toolbar .transform-tools button').count() == 3
    assert page.locator('.workbench .transform-tools').count() == 0
    page.screenshot(path=str(artifacts / 'live-timeline.png'), full_page=True)
    zoom = page.get_by_label('Масштаб', exact=True)
    page.locator('.board canvas').dispatch_event('wheel', {'deltaY': -100})
    assert zoom.input_value() == '105'
    timeline.get_by_role('button', name='Сбросить кадр').click()
    assert zoom.input_value() == '100'

    start = page.get_by_role('slider', name='Начало фрагмента')
    end = page.get_by_role('slider', name='Конец фрагмента')
    start.focus()
    before = value(page, 'Начало фрагмента')
    page.keyboard.press('ArrowRight')
    assert value(page, 'Начало фрагмента') > before

    end.focus()
    before = value(page, 'Конец фрагмента')
    page.keyboard.press('ArrowLeft')
    assert value(page, 'Конец фрагмента') < before

    box = end.bounding_box()
    assert box is not None
    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    page.mouse.down()
    page.mouse.move(box['x'] + box['width'] / 2 - timeline.bounding_box()['width'] * 0.12,
                    box['y'] + box['height'] / 2, steps=8)
    page.mouse.up()
    trimmed_end = value(page, 'Конец фрагмента')
    assert trimmed_end < before - 0.1, (before, trimmed_end)
    expected_duration = trimmed_end - value(page, 'Начало фрагмента')
    assert 0.1 <= expected_duration <= 5

    play = page.get_by_role('button', name='Воспроизвести отрезок')
    play.click()
    page.get_by_role('button', name='Пауза').wait_for()
    head = page.get_by_role('slider', name='Курсор воспроизведения')
    initial_head = value(page, 'Курсор воспроизведения')
    page.wait_for_function("""initial =>
      Number(document.querySelector('[aria-label="Курсор воспроизведения"]').getAttribute('aria-valuenow')) > initial
    """, arg=initial_head, timeout=3000)
    page.get_by_role('button', name='Пауза').click()
    page.get_by_role('button', name='Воспроизвести отрезок').wait_for()

    head.focus()
    before = value(page, 'Курсор воспроизведения')
    page.get_by_role('button', name='Следующий кадр').click()
    assert value(page, 'Курсор воспроизведения') > before
    before = value(page, 'Курсор воспроизведения')
    page.get_by_role('button', name='Предыдущий кадр').click()
    assert value(page, 'Курсор воспроизведения') < before

    page.set_viewport_size({'width': 390, 'height': 844})
    assert page.evaluate('document.documentElement.scrollWidth') == 390
    page.screenshot(path=str(artifacts / 'live-timeline-mobile.png'), full_page=True)

    page.get_by_role('button', name='WebP', exact=True).click()
    page.locator('[data-action="encode"]').click()
    page.locator('.savefile').wait_for(timeout=30000)
    result = page.locator('.board img').evaluate(inspect_animation)
    assert result['frames'] > 1, result
    assert abs(result['duration'] / 1_000_000 - expected_duration) <= 0.15, (expected_duration, result)

    load_media(page, animated_webp)
    assert value(page, 'Конец фрагмента') > 0
    assert page.locator('.tl-strip').evaluate('(canvas) => canvas.width') > 0
    assert not errors, errors


if __name__ == '__main__':
    with TemporaryDirectory() as temp, sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome', headless=True)
        try:
            test_timeline(browser.new_page(), Path(temp))
        finally:
            browser.close()
