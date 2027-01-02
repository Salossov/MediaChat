"""Checks the production HTML offline in a private, headless Chrome session."""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parent
html = root.parent / 'build' / 'MediaChat.html'
inspect = """async img => {
  const blob = await (await fetch(img.src)).blob()
  const decoder = new ImageDecoder({type:blob.type.replace('apng','png'),data:await blob.arrayBuffer()})
  await decoder.tracks.ready
  const frames = decoder.tracks.selectedTrack.frameCount
  const {image} = await decoder.decode({frameIndex:frames-1})
  const ctx = new OffscreenCanvas(image.displayWidth,image.displayHeight).getContext('2d')
  ctx.drawImage(image,0,0)
  const data = [image.displayWidth,image.displayHeight,frames,image.timestamp,ctx.getImageData(0,0,1,1).data[3]]
  image.close()
  decoder.close()
  return data
}"""


def test_site(page, folder):
    def action(name):
        page.locator(f'[data-action="{name}"]').click()

    def button(name):
        page.get_by_role('button', name=name, exact=True).first.click()

    def load(file):
        page.set_input_files('input[type=file]', file)
        page.wait_for_function("()=>document.querySelector('.stamp')||document.querySelector('.error')?.innerText")
        assert not page.locator('.error').last.inner_text(), page.locator('.error').last.inner_text()

    def convert():
        action('encode')
        page.wait_for_function("()=>document.querySelector('.savefile')||document.querySelector('.error')?.innerText")
        assert not page.locator('.error').last.inner_text(), page.locator('.error').last.inner_text()
        return page.locator('.board img').evaluate(inspect)

    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('request', lambda req: errors.append(req.url) if req.url.startswith(('http:', 'https:')) else None)
    page.context.set_offline(True)
    page.goto(html.as_uri())
    action('convert')
    action('sticker-mode')
    page.set_input_files('input[type=file]', {'name':'wrong.png','mimeType':'image/png','buffer':b'GIF89a'})
    page.get_by_text('GIF не поддерживается', exact=False).wait_for()
    load(root / 'assets' / 'cabin.png')
    button('Эмодзи')
    for fmt in ('WebP','PNG','AVIF'):
        button(fmt)
        size = convert()
        assert size[:3] == [96,96,1] and size[-1] == 0, (fmt,size)
        with page.expect_download() as save:
            page.locator('.savefile').click()
        path = folder / save.value.suggested_filename
        save.value.save_as(path)
        load(path)
    print('Still images, alpha, downloads, reimport and GIF rejection passed')
    button('Стикер')
    button('128 px')
    for extension,codec in [('mp4','libx264'), ('mkv','ffv1'), ('avi','mpeg4')]:
        path = folder / ('clip.' + extension)
        run(['ffmpeg','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=20:duration=1.5',
             '-c:v',codec,str(path)],check=True)
        load(path)
        def slider(label,value):
            page.get_by_label(label,exact=True).evaluate("""(el,value)=>{
                el.value=value
                el.dispatchEvent(new Event('input',{bubbles:true}))
                el.dispatchEvent(new Event('change',{bubbles:true}))
            }""",value)
        button('WebP')
        slider('Качество',80)
        slider('Начало',0.2)
        page.locator('.stamp').wait_for()
        slider('Длительность',1)
        slider('Частота',10)
        slider('Масштаб',100)
        for fmt in ('WebP','APNG','AVIF'):
            button(fmt)
            size = convert()
            assert size == [128,128,10,900000,0], (extension,fmt,size)
            if extension == 'mp4':
                with page.expect_download() as save:
                    page.locator('.savefile').click()
                save.value.save_as(folder / save.value.suggested_filename)
        button('WebP')
        button('Обрезать')
        action('rotate')
        button('Отразить по горизонтали')
        slider('Масштаб',150)
        page.locator('.board canvas').press('ArrowDown')
        assert convert()==[128,128,10,900000,255]
        button('Сбросить кадр')
        page.get_by_role('switch').click()
        assert convert()[:3] == [128,128,1]
        print(extension, 'passed')
    for path in folder.glob('clip-sticker.*'):
        load(path)
        assert page.get_by_role('switch').is_checked()
    long_clip = folder / 'long.mp4'
    run(['ffmpeg','-v','error','-f','lavfi','-i','testsrc2=size=128x128:rate=60:duration=30',
         '-c:v','libx264',str(long_clip)],check=True)
    load(long_clip)
    slider('Длительность',30)
    slider('Частота',60)
    button('AVIF')
    page.get_by_text('После сжатия примерно', exact=False).wait_for()
    assert convert()[:3] == [128,128,1800]
    print('30-second sticker, estimated size and 60 fps export passed')
    action('profile')
    action('wardrobe')
    for slot in ('skin','cape','wings'):
        action('part-'+slot)
        # A fresh offline profile can have no texture selected.
        if not page.get_by_role('button',name='Скачать PNG',exact=True).count():
            path = folder / (slot + '.png')
            size = '64x64' if slot == 'skin' else '64x32'
            run(['ffmpeg','-v','error','-f','lavfi','-i','color=blue:size='+size,
                 '-frames:v','1',str(path)],check=True)
            page.get_by_label('Загрузить PNG').set_input_files(path)
            page.get_by_role('button',name='Скачать PNG',exact=True).wait_for()
        previous = page.locator('.gallery button').count()
        with page.expect_download() as save:
            button('Скачать PNG')
        page.set_input_files('input[type=file]', save.value.path())
        page.locator('.gallery button').nth(previous).wait_for()
        page.set_input_files('input[type=file]', root / 'assets' / 'cabin.png')
        page.get_by_text('Нужен PNG', exact=False).wait_for()
        assert page.locator('.gallery button').last.get_attribute('aria-pressed') == 'true'
    action('save')
    for width in (320,390,768,1024,1440):
        page.set_viewport_size({'width':width,'height':820})
        for name in ('converter','profile','overview','wardrobe','security'):
            if name=='profile' and width<=660:
                page.get_by_role('button',name='Меню редактора').click()
            action(name)
            assert page.evaluate('document.documentElement.scrollWidth') == width, (name,width)
    assert not errors, errors
    print('Animated reimport, wardrobe, responsive pages and network isolation passed')


if __name__ == '__main__':
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome',headless=True)
        try:
            test_site(browser.new_page(),Path(tmp))
        finally:
            browser.close()
