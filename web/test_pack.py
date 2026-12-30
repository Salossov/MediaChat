"""Runs the pack admin against a real loopback Bun service and temporary data."""
import os
import secrets
import socket
import subprocess
import time
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
FLAGS = subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0


def main():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = str(sock.getsockname()[1])
    origin = 'http://127.0.0.1:' + port
    with TemporaryDirectory(prefix='MediaChat pack test ') as folder:
        archive=Path(folder)/'client.zip'
        with zipfile.ZipFile(archive,'w',compression=zipfile.ZIP_DEFLATED) as bundle:
            bundle.writestr('mods/archive.jar',b'archive-mod')
            bundle.writestr('config/archive.toml',b'enabled=true\n')
            bundle.writestr('saves/private-world.dat',b'private')
        env = dict(os.environ, MEDIA_CHAT_DATA=folder, MEDIA_CHAT_PORT=port, MEDIA_CHAT_URL=origin,
                   MEDIA_CHAT_SERVER_KEY=secrets.token_hex(), MICROSOFT_CLIENT_ID='', MICROSOFT_CLIENT_SECRET='')
        with subprocess.Popen(['bun', 'run', 'index.ts'], cwd=ROOT / 'backend', env=env, creationflags=FLAGS,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as server:
            try:
                for _ in range(60):
                    if server.poll() is not None:
                        raise RuntimeError('Bun failed to start')
                    try:
                        with urlopen(origin + '/api/health', timeout=.5):
                            break
                    except Exception:
                        time.sleep(.2)
                else:
                    raise TimeoutError('Bun did not become ready')
                with sync_playwright() as playwright:
                    browser = playwright.chromium.launch(channel='chrome', headless=True)
                    page = browser.new_page()
                    page.set_default_timeout(10000)
                    errors = []
                    page.on('pageerror', lambda error: errors.append(str(error)))
                    page.on('response', lambda response: print('HTTP',response.status,response.url) if response.status>=400 else None)
                    page.on('response', lambda response: print('PACK',response.status,response.url) if '/api/pack/admin' in response.url else None)
                    page.goto(origin)
                    page.get_by_role('button', name='Зарегистрироваться').click()
                    page.locator('#nick').fill('PackOwner')
                    page.locator('#email').fill('pack-owner@example.test')
                    page.locator('#pass').fill(secrets.token_urlsafe(24))
                    page.get_by_role('button', name='Создать аккаунт').click()
                    page.get_by_role('heading', name='Профиль').wait_for()
                    page.get_by_role('button', name='Администрирование').click()
                    page.get_by_role('button', name='Сборка игры', exact=True).click()
                    if os.environ.get('MEDIACHAT_TEST_MODRINTH')=='1':
                        page.get_by_role('button',name='Modrinth',exact=True).click()
                        page.get_by_label('Поиск на Modrinth').fill('watermedia')
                        page.get_by_role('button',name='Найти',exact=True).click()
                        hit=page.locator('.pack-results article').filter(has_text='WaterMedia').first
                        hit.wait_for(timeout=65000)
                        hit.get_by_role('button',name='Добавить',exact=True).click()
                        page.locator('.pack-file').first.wait_for(timeout=55000)
                        linked=page.request.get(origin+'/api/pack/admin').json()['items'][0]
                        assert linked['modrinthUrl'].startswith('https://cdn.modrinth.com/') and len(linked['sha512'])==128
                        print('Modrinth live mirror',linked['name'],linked['size'])
                        page.get_by_role('button',name='Удалить '+linked['name']).click()
                        page.locator('.pack-file').first.wait_for(state='detached')
                    page.get_by_role('button', name='Импорт сборки', exact=True).click()
                    page.locator('input[accept=".zip,.mrpack"]').set_input_files(str(archive))
                    page.get_by_role('button', name='Импортировать', exact=True).click()
                    page.get_by_text('archive.jar',exact=True).wait_for()
                    page.locator('.pack-admin').get_by_role('button', name='Файлы', exact=True).click()
                    page.get_by_text('archive.toml',exact=True).wait_for()
                    assert page.locator('.pack-file').count()==1
                    page.get_by_role('button', name='Моды', exact=True).click()
                    with page.expect_response(lambda response:'/api/pack/admin/update/check' in response.url and response.status==200):
                        page.get_by_role('button',name='Проверить обновления').click()
                    page.reload()
                    page.get_by_role('button',name='Администрирование').click()
                    page.get_by_role('button',name='Сборка игры',exact=True).click()
                    page.get_by_text('archive.jar',exact=True).wait_for()
                    assert page.locator('.pack-file').count()==1
                    page.get_by_role('button', name='Добавить файл').click()
                    jar = Path(folder) / 'second.jar'
                    jar.write_bytes(b'second-mod-jar')
                    page.locator('input[type="file"][accept=".jar"]').set_input_files(str(jar))
                    page.get_by_label('Путь').fill('mods/second.jar')
                    page.get_by_role('button', name='Добавить', exact=True).click()
                    page.get_by_text('second.jar', exact=True).wait_for()
                    config = Path(folder) / 'test.toml'
                    config.write_text('enabled=true\n', encoding='utf-8')
                    page.locator('.pack-admin').get_by_role('button', name='Файлы', exact=True).click()
                    page.get_by_role('button', name='Добавить файл').click()
                    page.locator('input[type="file"][accept*=".toml"]').set_input_files(str(config))
                    page.get_by_label('Путь').fill('config/test-mod.toml')
                    page.get_by_role('button', name='Добавить', exact=True).click()
                    page.get_by_text('test-mod.toml', exact=True).wait_for()
                    page.get_by_role('button', name='Моды', exact=True).click()
                    second_item = page.locator('.pack-file').filter(has_text='second.jar')
                    second_item.get_by_role('button', name='Удалить second.jar').click()
                    second_item.get_by_role('button', name='Удалить', exact=True).click()
                    page.get_by_text('second.jar', exact=True).wait_for(state='detached')
                    page.get_by_label('Версия сборки').fill('0.4.0')
                    page.get_by_role('button', name='Опубликовать', exact=True).click()
                    page.get_by_role('button', name='Опубликовать в stable').click()
                    page.get_by_text('Сборка 0.4.0 опубликована в stable', exact=True).wait_for()
                    page.get_by_role('button', name='История', exact=True).click()
                    page.get_by_text('История релизов', exact=True).wait_for()
                    page.screenshot(path=str(ROOT/'build/live-modpack.png'),full_page=True)
                    published = page.request.get(origin + '/api/pack/admin').json()
                    assert published['status'] == 'published', published
                    assert any(item['path']=='config/test-mod.toml' for item in published['items']), published
                    assert len(published['items']) == 3, published
                    assert not any(item['path'].startswith('saves/') for item in published['items']), published
                    assert not errors, errors
                    browser.close()
            finally:
                server.terminate()
                try:
                    server.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait(timeout=3)
                log = server.stdout.read().decode(errors='replace') if server.stdout else ''
                if log:
                    print('backend log', log[-5000:])
    print('real ZIP import, hash-check refresh, local add/delete, and publish passed')


if __name__ == '__main__':
    main()
