"""Real loopback service, Chrome and tray client transport. No launcher or production database."""
import os
import secrets
import socket
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    port = str(sock.getsockname()[1])
origin = 'http://127.0.0.1:' + port
flags = subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0


def check_site(page):
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('response', lambda r: print(r.status, r.url.split('?')[0]) if r.status >= 400 else None)
    page.set_default_timeout(10000)

    def action(name):
        page.locator('[data-action='+name+']').click()

    def button(name):
        page.get_by_role('button', name=name, exact=True).first.click()

    def snap(name):
        page.mouse.move(0,0)
        page.evaluate("document.activeElement?.blur()")
        page.wait_for_function("()=>!document.querySelector('#toast').innerText")
        page.wait_for_timeout(250)
        page.screenshot(path=str(root / 'build' / ('live-'+name+'.png')), full_page=True)

    page.goto(origin)
    button('Зарегистрироваться')
    page.fill('#nick','Timber')
    page.fill('#email','timber@example.org')
    page.fill('#pass',secrets.token_urlsafe(24))
    button('Создать аккаунт')
    button('Пропустить')
    action('profile')
    action('wardrobe')
    page.locator('.gallery button').nth(1).click()
    action('save')
    page.wait_for_function("()=>document.querySelector('#toast').innerText")
    page.reload()
    action('wardrobe')
    page.wait_for_function("()=>document.querySelectorAll('.gallery button').length===5")
    print('Account and wardrobe restored')
    action('files')
    page.locator('.files-empty').wait_for()
    with page.expect_response(lambda response: response.url.split('?')[0] == origin + '/api/drive' and response.request.method == 'GET'):
        page.set_input_files('input[type=file]',str(root/'web'/'assets'/'lake.png'))
    files_response = page.request.get(origin + '/api/files')
    assert files_response.ok, files_response.status
    original_files = files_response.json()
    original_button = page.locator('button[data-file-id]').first
    original_id = original_button.get_attribute('data-file-id')
    assert original_id, 'Uploaded file button has no data-file-id'
    assert original_id in str(original_files), original_files
    original_button.click()
    button('Включить ссылку')
    page.get_by_text('Отключить ссылку').wait_for()
    button('Опубликовать для WaterMedia')
    uri=page.locator('.drive-link code').inner_text()
    assert uri.startswith('water://remote/')
    water_path=origin+'/watermedia/'+uri.split('/')[-1]
    seek=page.request.get(water_path,headers={'Range':'bytes=0-7'})
    assert seek.status==206 and seek.body()==(root/'web'/'assets'/'lake.png').read_bytes()[:8]
    button('Отозвать ссылку WaterMedia')
    page.get_by_text('Опубликовать для WaterMedia',exact=True).wait_for()
    assert page.request.get(water_path).status==404
    button('Отключить ссылку')
    button('Включить ссылку')
    button('Открыть в редакторе')
    page.locator('[data-action=rotate]').wait_for()
    page.locator('.stamp').wait_for()
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth') == 390, 'editor overflows mobile viewport'
    snap('editor-mobile')
    page.set_viewport_size({'width':1366,'height':910})
    snap('editor')
    button('Обрезать')
    action('rotate')
    action('encode')
    page.locator('[data-action=save-copy]').wait_for()
    action('save-copy')
    page.locator('[data-action=open-copy]').wait_for()
    action('open-copy')
    page.wait_for_function("""originalId => [...document.querySelectorAll('button[data-file-id]')].some(el => el.dataset.fileId !== originalId)""", arg=original_id)
    file_buttons = page.locator('button[data-file-id]')
    states = file_buttons.evaluate_all("""els => els.map(el => ({id:el.dataset.fileId,selected:el.getAttribute('aria-pressed')==='true'||el.classList.contains('selected')}))""")
    copies = [item for item in states if item['id'] != original_id]
    assert copies, states
    copy_id = copies[0]['id']
    assert any(item['id'] == copy_id and item['selected'] for item in copies), states
    current_files = page.request.get(origin + '/api/files').json()
    assert copy_id in str(current_files) and original_id in str(current_files), current_files
    page.locator('input[type=search]').fill('STICKER')
    assert file_buttons.count()==1 and file_buttons.first.get_attribute('data-file-id')==copy_id
    page.locator('input[type=search]').fill('')
    page.locator('button[data-file-id="'+original_id+'"]').click()
    page.get_by_text('Отключить ссылку').wait_for()
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth') == 390, 'files overflows mobile viewport'
    snap('files-mobile')
    page.set_viewport_size({'width':1366,'height':910})
    snap('files')
    page.set_input_files('#files-upload',[str(root/'web'/'assets'/p) for p in ['cabin.png','lake.png']])
    page.wait_for_function("()=>document.querySelectorAll('button[data-file-id]').length===4")
    page.get_by_label('Фильтр по доступу').select_option('shared')
    assert file_buttons.count()==1 and file_buttons.first.get_attribute('data-file-id')==original_id
    print('Editor, private copy, search, multi-upload and share filter passed')
    page.get_by_label('Фильтр по доступу').select_option('all')
    button('Новая папка')
    modal = page.locator('.drive dialog[open]')
    modal.locator('input').fill('Материалы')
    modal.locator('.primary').click()
    folder = page.locator('button[data-folder-id]').first
    folder.wait_for()
    folder_id = folder.get_attribute('data-folder-id')
    button('Открыть доступ')
    viewer = page.context.browser.new_page()
    credentials = dict(name='Skye',email='skye@example.org',password=secrets.token_urlsafe(24))
    assert viewer.request.post(origin+'/api/register',data=credentials).ok
    modal.locator('input').fill('Skye')
    button('Предоставить доступ')
    modal.locator('.drive-grant').wait_for()
    button('Готово')
    button('Снять выделение')
    page.locator('input[aria-label="Выбрать cabin.png"]').check()
    page.locator('input[aria-label="Выбрать lake-sticker.webp"]').check()
    button('Переместить')
    modal.locator('select').select_option(label='Материалы')
    modal.locator('.primary').click()
    page.wait_for_function("()=>document.querySelectorAll('button[data-file-id]').length===2")
    viewer.goto(origin)
    viewer.locator('[data-action=files]').click()
    viewer.locator('[data-drive=shared]').click()
    viewer.get_by_role('button',name='Открыть Материалы',exact=True).click()
    viewer.locator('button[data-file-id]').first.click()
    assert viewer.locator('button[data-file-id]').count()==2
    assert not viewer.get_by_role('button',name='Переименовать').count()
    assert viewer.locator('.drive-detail img').evaluate('async el=>{await el.decode();return el.naturalWidth>0}')
    folder.click()
    button('Открыть доступ')
    with page.expect_response('**/api/drive/access') as reply:
        modal.locator('.drive-grant select').select_option('editor')
    assert reply.value.ok
    button('Готово')
    viewer.get_by_role('button',name='Обновить диск').click()
    viewer.get_by_role('button',name='Переименовать',exact=True).click()
    viewer.locator('dialog[open] input').fill('Замок.png')
    viewer.locator('dialog[open] .primary').click()
    viewer.locator('button[title="Замок.png"]').wait_for()
    button('Открыть доступ')
    button('Отозвать доступ Skye')
    modal.locator('.drive-grant').wait_for(state='detached')
    button('Готово')
    assert not viewer.request.get(origin+'/api/drive').json()['files']
    viewer.close()
    button('В избранное')
    page.locator('.favorite').wait_for()
    button('Сетка')
    snap('drive-grid')
    button('В корзину')
    modal.locator('.primary').click()
    folder.wait_for(state='detached')
    page.locator('[data-drive=trash]').click()
    folder.click()
    button('Восстановить')
    folder.wait_for(state='detached')
    page.locator('[data-drive=stars]').click()
    folder.wait_for()
    assert folder.get_attribute('data-folder-id')==folder_id
    page.get_by_role('button',name='Открыть Материалы',exact=True).click()
    assert file_buttons.count()==2
    print('Two accounts, roles, bulk move, grid, stars, trash and restore passed')
    action('profile')
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth') == 390, 'profile overflows mobile viewport'
    page.set_viewport_size({'width':1366,'height':910})
    snap('profile')
    action('converter')
    snap('editor-start')
    action('packs')
    button('Создать набор')
    page.locator('dialog[open] input[type=text]').fill('Озера')
    page.locator('dialog[open] .primary').click()
    button('Добавить из файлов')
    page.locator('#pack-file').select_option(index=1)
    page.locator('dialog[open] input[type=text]').fill('Утро')
    page.locator('dialog[open] .primary').click()
    page.wait_for_function("()=>document.querySelector('.pack-detail img')?.naturalWidth>0")
    snap('packs')
    action('admin')
    page.get_by_role('tab', name='Роли и права').click()
    button('Создать роль')
    page.locator('input[placeholder="Например, модератор"]').fill('Модератор')
    page.locator('form.admin-role-editor button[type=submit]').click()
    page.get_by_text('Модератор',exact=True).first.wait_for()
    snap('roles')
    print('Files, packs and roles passed')
    page.get_by_role('tab', name='Серверы').click()
    button('Добавить сервер')
    page.get_by_placeholder('main',exact=True).fill('main')
    page.get_by_placeholder('Основной сервер').fill('Лесное озеро')
    page.get_by_placeholder('play.example.org:25565').fill('127.0.0.1:25565')
    button('Сохранить')
    page.get_by_role('heading',name='Лесное озеро').wait_for()
    page.get_by_role('tab', name='Мониторинг').click()
    page.get_by_label('Включить сбор показателей').check()
    button('Сохранить политику')
    page.get_by_text('Политика диагностики сохранена').wait_for()
    page.get_by_role('tab', name='Модерация').click()
    page.locator('.moderation .issue input').fill('Skye')
    page.locator('.moderation .issue textarea').fill('Проверка уведомления')
    page.once('dialog',lambda dialog:dialog.accept())
    button('Применить')
    page.get_by_text('Skye · Предупреждение').wait_for()
    action('community')
    page.locator('#friend-nickname').fill('Skye')
    button('Добавить')
    page.get_by_text('Запрос отправлен',exact=True).wait_for()
    for width in (390,1366):
        page.set_viewport_size({'width':width,'height':910})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'),width
    action('profile')
    action('security')
    page.get_by_role('heading',name='Активные сеансы').wait_for()
    page.get_by_role('heading',name='Коды смены забытого пароля').wait_for()
    print('Registry, metrics policy, moderation, friend request and account security passed')
    for path, data in [('config/example/demo.toml',b'active=true'),('mods/demo.jar',b'fixture')]:
        r=page.request.post(origin+'/api/pack/admin/item',multipart={
            'path':path,'file':{'name':path.split('/')[-1],'mimeType':'application/octet-stream','buffer':data}})
        assert r.ok,r.text()
    assert page.request.post(origin+'/api/pack/admin/publish',data={'version':'integration-1'}).ok
    harness = root / 'build' / 'desktop' / 'Integration.exe'
    with subprocess.Popen([str(harness),origin],stdout=subprocess.PIPE,creationflags=flags) as app:
        url=app.stdout.readline().decode().strip()
        assert url.startswith(origin+'/?device='),url
        page.goto(url)
        button('Подтвердить вход')
        assert app.wait(timeout=45)==0
        assert app.stdout.readline().strip()==b'OK'
    assert page.request.get(origin+'/api/admin/reports').json()['reports'][0]['text']=='Integration test'
    print('Browser approval, desktop login, JAR download, installation, integrity, report and logout passed')
    assert not errors,errors


with TemporaryDirectory() as tmp, sync_playwright() as pw:
    env=dict(os.environ,MEDIA_CHAT_DATA=tmp,MEDIA_CHAT_PORT=port,MEDIA_CHAT_URL=origin,
             MICROSOFT_CLIENT_ID='',MICROSOFT_CLIENT_SECRET='',MEDIA_CHAT_SERVER_KEY=secrets.token_hex())
    with subprocess.Popen(['bun','run','index.ts'],cwd=root/'backend',env=env,creationflags=flags) as server:
        try:
            for _ in range(50):
                if server.poll() is not None:
                    raise RuntimeError('Bun failed to start')
                try:
                    with urlopen(origin+'/api/health',timeout=.4):
                        break
                except OSError:
                    time.sleep(.1)
            browser=pw.chromium.launch(channel='chrome',headless=True)
            page=browser.new_page(viewport={'width':1366,'height':910})
            try:
                check_site(page)
            except Exception:
                print(page.locator('body').inner_text()[:750])
                raise
            finally:
                browser.close()
        finally:
            server.terminate()
