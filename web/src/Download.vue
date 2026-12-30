<script setup lang="ts">
import {onMounted, ref} from 'vue'
import {ArrowLeft, Download} from 'lucide-vue-next'
import {useSite} from './store'

const site=useSite()
const title=ref<HTMLHeadingElement>()
const {origin, hostname, protocol}=window.location
const canConnect=protocol==='https:'||['localhost','127.0.0.1','[::1]'].includes(hostname)

onMounted(()=>title.value?.focus({preventScroll:true}))
</script>

<template>
  <div class="desktop-download">
    <button class="subtle download-back" type="button" @click="site.page='profile'">
      <ArrowLeft :size="17" aria-hidden="true"/>К профилю
    </button>
    <section class="download-intro" aria-labelledby="desktop-title">
      <div class="download-summary">
        <h1 id="desktop-title" ref="title" tabindex="-1">MediaChat для Windows</h1>
        <p>Устанавливайте и обновляйте сборки Minecraft из MediaChat в выбранной папке игры.</p>
        <div class="download-file">
          <a v-if="site.config?.desktop" class="primary download-link" href="/download/MediaChat.exe" download>
            <Download :size="18" aria-hidden="true"/>Скачать MediaChat.exe
          </a>
          <p v-else role="status">Скачивание пока недоступно на этом сервере.</p>
          <p class="download-requirements">Автономная сборка для Windows 11 x64. .NET и Windows App SDK входят в EXE.</p>
        </div>
      </div>
      <div class="download-start">
        <h2>Первый запуск</h2>
        <ol>
          <li>Запустите MediaChat.exe. В поле «Сервер MediaChat» укажите <code v-if="canConnect">{{origin}}</code><template v-else>домен или IP-адрес сервера с портом при необходимости</template> и нажмите «Применить». Приложение проверит подключение.</li>
          <li>Нажмите «Войти в аккаунт». В браузере сверьте код и подтвердите вход на сайте.</li>
          <li>Откройте настройки через шестеренку. Выберите лаунчер и инстанс Minecraft. Для Prism можно создать инстанс через импорт, а в разделе «Лаунчер» установить Java 21 через Jabba.</li>
          <li>Закройте Minecraft. При желании выберите необязательные моды или целые группы, зависимости добавятся автоматически. Подтвердите установку и нажмите «Играть».</li>
        </ol>
      </div>
    </section>
    <section class="download-details" aria-labelledby="desktop-features-title">
      <h2 id="desktop-features-title">Возможности приложения</h2>
      <dl>
        <div>
          <dt>Поиск установленных сборок</dt>
          <dd>Приложение находит профили Minecraft Launcher, Prism Launcher и Modrinth App. Папку игры также можно выбрать вручную.</dd>
        </div>
        <div>
          <dt>Обновления из трея</dt>
          <dd>При публикации сборки клиент получает событие от сервера. Автообновление включено по умолчанию. Моды обновляются после выхода из игры, а для ресурспаков и шейдерпаков можно разрешить обновление во время игры.</dd>
        </div>
        <div>
          <dt>Обновления MediaChat</dt>
          <dd>Для новых настроек приложение автоматически устанавливает подписанные обновления. Этот выбор можно изменить в разделе «Обновления».</dd>
        </div>
      </dl>
    </section>
  </div>
</template>

<style scoped>
.desktop-download {
  display: grid;
  gap: 20px;
}

.download-back {
  justify-self: start;
  padding-inline: 12px;
}

.download-intro,
.download-details {
  min-width: 0;
  padding: clamp(16px, 3vw, 32px);
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--well);
}

.download-intro {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: clamp(24px, 4vw, 56px);
}

.download-summary {
  display: grid;
  align-content: center;
  gap: 16px;
}

.download-summary h1 {
  font-size: clamp(30px, 4vw, 48px);
  font-weight: 600;
}

.download-summary > p { max-width: 42ch }

.download-file {
  display: grid;
  justify-items: start;
  gap: 8px;
}

.download-link {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding-block: 8px;
  text-decoration: none;
}

.download-link:hover { background: #acf1d7 }

.download-requirements { font-size: 13px }

.download-start {
  min-width: 0;
  padding-inline-start: clamp(24px, 4vw, 56px);
  border-inline-start: 1px solid var(--line);
}

.desktop-download h2 {
  font-size: 20px;
  font-weight: 600;
}

.download-start ol {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  margin: 16px 0 0;
  padding-inline-start: 1.25em;
  color: var(--dim);
}

.download-start code {
  color: var(--text);
  overflow-wrap: anywhere;
}

.download-details dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 20px 32px;
  margin: 20px 0 0;
}

.download-details dt { font-weight: 600 }

.download-details dd {
  margin: 4px 0 0;
  color: var(--dim);
}

@media (max-width: 760px) {
  .download-intro,
  .download-details dl { grid-template-columns: minmax(0, 1fr) }

  .download-start {
    padding: 20px 0 0;
    border-inline-start: 0;
    border-top: 1px solid var(--line);
  }
}
</style>
