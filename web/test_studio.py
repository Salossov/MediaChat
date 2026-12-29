"""Production UI, real codecs and an offline multi-track edit."""
from pathlib import Path
from subprocess import run, check_output
from tempfile import TemporaryDirectory
import json
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
out = root / 'build'
with TemporaryDirectory() as d, sync_playwright() as pw:
    path = Path(d)
    source = path / 'Лесное озеро.mp4'
    sound = path / 'Голос.wav'
    source2 = path / 'Вечер.png'
    source2.write_bytes((root/'web/assets/cabin.png').read_bytes())
    run(['ffmpeg','-v','error','-loop','1','-i',str(root/'web/assets/lake.png'),'-t','4','-vf','scale=640:360','-pix_fmt','yuv420p','-c:v','libx264',str(source)],check=True)
    run(['ffmpeg','-v','error','-f','lavfi','-i','sine=frequency=550:sample_rate=48000:duration=2','-c:a','pcm_s16le',str(sound)],check=True)
    browser=pw.chromium.launch(channel='chrome',headless=True,args=['--mute-audio'])
    page=browser.new_page(viewport={'width':1450,'height':920},has_touch=True)
    errors=[]
    page.on('pageerror',lambda e: errors.append(str(e)))
    page.on('request',lambda r: errors.append(r.url) if r.url.startswith(('http:','https:')) else None)
    page.context.set_offline(True)
    page.goto((out/'MediaChat.html').as_uri())
    page.locator('[data-action=convert]').click()
    page.set_default_timeout(12000)
    page.locator('.cut-bin input[type=file]').set_input_files([source,source2])
    page.wait_for_function("()=>document.querySelectorAll('.cut-clip').length===2 || document.querySelector('.cut-warning')")
    assert not page.locator('.cut-warning').count(),page.locator('.cut-warning').inner_text()
    page.get_by_title('К началу',exact=True).click()
    page.locator('.cut-bin input[type=file]').set_input_files(sound)
    page.locator('[data-track=audio] .cut-clip').wait_for()
    page.locator('.cut-bin').get_by_title('Добавить текст').click()
    page.get_by_label('Текст титра').fill('Лесное озеро')
    page.get_by_label('Название проекта').fill('Закат у озера')
    page.get_by_title('Пуск',exact=True).click()
    page.wait_for_timeout(650)
    page.get_by_title('Пауза',exact=True).click()
    assert page.locator('.cut-playback output').first.inner_text()!='00:00:00'
    clip=page.locator('[data-track=video] .cut-clip').first
    clip.click()
    page.get_by_title('Разрезать по курсору',exact=False).click()
    assert page.locator('[data-track=video] .cut-clip').count()==3
    page.get_by_title('Отменить (Ctrl+Z)').click()
    assert page.locator('[data-track=video] .cut-clip').count()==2
    page.get_by_title('Повторить (Ctrl+Shift+Z)').click()
    page.get_by_title('Сохранить проект в браузере',exact=False).click()
    page.wait_for_function("()=>document.querySelector('#toast').innerText.includes('сохранен')")
    page.get_by_title('Удалить с дорожки').click()
    page.get_by_title('Открыть последний проект в браузере').click()
    page.wait_for_function("()=>document.querySelectorAll('[data-track=video] .cut-clip').length===3")
    page.get_by_title('Следующий кадр').click()
    page.locator('[data-track=video] .cut-clip').first.click()
    page.wait_for_function("()=>!document.querySelector('#toast').innerText")
    assert page.locator('.cut-fields').first.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    page.wait_for_timeout(250)
    page.screenshot(path=str(out/'live-studio.png'),full_page=True)
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth')==390
    page.wait_for_timeout(250)
    dock=page.locator('.cut-dock')
    assert 830 <= dock.evaluate('el=>el.getBoundingClientRect().bottom') <= 844
    assert page.locator('.cut-monitor').evaluate('el=>el.getBoundingClientRect().height')>195
    page.screenshot(path=str(out/'live-studio-mobile.png'),full_page=True)
    dock.get_by_text('Свойства').tap()
    page.locator('.cut-inspector').wait_for()
    page.screenshot(path=str(out/'live-studio-settings.png'))
    page.get_by_title('Закрыть свойства').tap()
    dock.get_by_text('Медиа').tap()
    page.locator('.cut-library').wait_for()
    page.get_by_title('Закрыть медиатеку').tap()
    for w,h in [(320,568),(360,640),(412,915),(430,932)]:
        page.set_viewport_size({'width':w,'height':h})
        page.wait_for_timeout(120)
        assert page.evaluate('document.documentElement.scrollWidth')==w
        assert dock.evaluate('el=>el.getBoundingClientRect().bottom')<=h+1,(w,h)
        assert page.locator('.cut-monitor').evaluate('el=>el.getBoundingClientRect().height')>100
    page.set_viewport_size({'width':390,'height':844})
    page.get_by_role('button',name='Меню редактора').click()
    page.locator('.top nav').wait_for()
    page.get_by_role('button',name='Меню редактора').click()
    page.set_viewport_size({'width':1450,'height':920})
    page.get_by_role('button',name='Экспорт',exact=True).click()
    modal=page.locator('dialog[open]')
    modal.get_by_label('Разрешение').select_option('360')
    modal.get_by_role('button',name='Создать MP4').click()
    page.wait_for_function("()=>document.querySelector('dialog[open] a[download], dialog[open] .error')",timeout=60000)
    assert not modal.locator('.error').count(),modal.inner_text()
    with page.expect_download() as save:
        modal.locator('a[download]').click()
    mp4=path/'result.mp4'
    save.value.save_as(mp4)
    probe=json.loads(check_output(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(mp4)]))
    assert {s['codec_name'] for s in probe['streams']}=={'h264','aac'}
    assert abs(float(probe['format']['duration'])-7)<.12
    raw=check_output(['ffmpeg','-v','error','-i',str(mp4),'-t','1','-ac','1','-ar','8000','-f','u8','-'])
    assert max(raw)-min(raw)>10
    for at in ('1','3','5'):
        raw=check_output(['ffmpeg','-v','error','-ss',at,'-i',str(mp4),'-frames:v','1','-vf','scale=24:16','-pix_fmt','rgb24','-f','rawvideo','-'])
        assert max(raw)>50,at
    modal.get_by_role('button',name='Открыть в редакторе стикеров').click()
    page.locator('.editor-timeline').wait_for()
    assert not errors,errors
    print('Multitrack clips, text, history, draft, playback, MP4 frames + AAC and sticker handoff passed')
    browser.close()
