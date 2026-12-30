<script setup lang="ts">
import {computed,onMounted,ref} from 'vue'
import {Copy,RefreshCw,Smartphone,Monitor,Gamepad2} from 'lucide-vue-next'
import {errorText,get,post} from './api'
import {useSite} from './store'

type SessionInfo={id:string,current:boolean,kind:string,expires:number,createdAt:number|null,userAgent?:string|null}
type State={enabled:boolean,recoveryCount:number,passwordRecoveryCount:number,sessions:SessionInfo[]}
const site=useSite()
const state=ref<State|null>(null),loading=ref(false),error=ref(''),code=ref(''),setup=ref<{secret:string,uri:string}|null>(null)
const recoveryCodes=ref<string[]>([])
const passwordRecoveryCodes=ref<string[]>([])
const currentPassword=ref(''),reauthCode=ref('')
const browserFamilies: [RegExp,string][]=[
  [/\b(?:Edg|EdgA|EdgiOS|Edge)\//i,'Microsoft Edge'],
  [/\bYaBrowser\//i,'Яндекс Браузер'],
  [/\b(?:OPR|Opera|OPiOS)\//i,'Opera'],
  [/\bVivaldi\//i,'Vivaldi'],
  [/\bSamsungBrowser\//i,'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//i,'Firefox'],
  [/\bChromium\//i,'Chromium'],
  [/\b(?:Chrome|CriOS)\//i,'Chrome'],
  [/\bSafari\//i,'Safari'],
]

function sessionDevice(item:SessionInfo){
  if(item.kind==='game')return {name:'Minecraft',platform:'',icon:Gamepad2}
  if(item.kind==='desktop')return {name:'Приложение MediaChat',platform:'',icon:Monitor}
  if(item.kind!=='web')return {name:'Устройство MediaChat',platform:'',icon:Monitor}

  const agent=item.userAgent||(item.current?navigator.userAgent:'')
  const name=browserFamilies.find(([pattern])=>pattern.test(agent))?.[1]||'Браузер'
  const tablet=/iPad|Macintosh.*Mobile/i.test(agent)
  const platform=tablet?'iPadOS':/iPhone|iPod/i.test(agent)?'iOS':
    /Android/i.test(agent)?'Android':/Windows/i.test(agent)?'Windows':
    /CrOS/i.test(agent)?'ChromeOS':/Macintosh|Mac OS X/i.test(agent)?'macOS':
    /Linux/i.test(agent)?'Linux':''
  const icon=tablet||/iPhone|iPod|Android|Mobile/i.test(agent)?Smartphone:Monitor
  return {name,platform,icon}
}

const sessions=computed(()=>(state.value?.sessions||[])
  .map(item=>({...item,...sessionDevice(item)}))
  .sort((left,right)=>Number(right.current)-Number(left.current)))
async function refresh(){
  loading.value=true;error.value=''
  try{state.value=await get<State>('/api/security')}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function beginSetup(){
  loading.value=true;error.value=''
  try{setup.value=await post('/api/security/totp/setup')}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function enable(){
  loading.value=true;error.value=''
  try{const result=await post<{recoveryCodes:string[]}>('/api/security/totp/enable',{code:code.value.trim()});recoveryCodes.value=result.recoveryCodes;setup.value=null;code.value='';await refresh()}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function disable(){
  loading.value=true;error.value=''
  try{await post('/api/security/totp/disable',{code:code.value.trim()});code.value='';recoveryCodes.value=[];await refresh();site.note('Двухфакторная защита отключена')}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function rotate(){
  loading.value=true;error.value=''
  try{const result=await post<{recoveryCodes:string[]}>('/api/security/recovery/rotate',{code:code.value.trim()});recoveryCodes.value=result.recoveryCodes;code.value='';await refresh()}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function issuePasswordCodes(){
  loading.value=true;error.value=''
  try{
    const result=await post<{recoveryCodes:string[]}>('/api/security/password-recovery/issue',{currentPassword:currentPassword.value,code:reauthCode.value.trim()})
    passwordRecoveryCodes.value=result.recoveryCodes;currentPassword.value='';reauthCode.value='';await refresh()
  }catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function revoke(item:SessionInfo){
  if(loading.value)return
  loading.value=true;error.value=''
  try{await post('/api/security/sessions/'+encodeURIComponent(item.id)+'/revoke');await refresh();site.note('Сеанс завершен')}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
async function copyCodes(){
  try{await navigator.clipboard.writeText(recoveryCodes.value.join('\n'));site.note('Коды восстановления скопированы')}
  catch{error.value='Не удалось скопировать коды. Выделите их и скопируйте вручную.'}
}
async function copyPasswordCodes(){
  try{await navigator.clipboard.writeText(passwordRecoveryCodes.value.join('\n'));site.note('Коды смены пароля скопированы')}
  catch{error.value='Не удалось скопировать коды. Выделите их и сохраните отдельно.'}
}
const sessionDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short'})
const expiryDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium'})
onMounted(refresh)
</script>
<template>
  <section class="security-panel" aria-label="Безопасность аккаунта">
    <div v-if="error" class="security-feedback">
      <p class="error" role="alert">{{error}}</p>
      <button type="button" class="secondary" :disabled="loading" @click="refresh"><RefreshCw :size="16" aria-hidden="true"/>Обновить</button>
    </div>
    <section class="security-block security-sessions" aria-labelledby="security-sessions-title">
      <h2 id="security-sessions-title">Активные сеансы</h2>
      <p v-if="!state&&!error" role="status">Загружаем сеансы…</p>
      <p v-else-if="state&&!sessions.length">Активных сеансов нет</p>
      <ul v-if="sessions.length" class="security-session-list">
        <li v-for="item in sessions" :key="item.id" class="security-session">
          <component :is="item.icon" class="security-session-icon" :size="20" aria-hidden="true"/>
          <div class="session-meta">
            <strong>{{item.name}}<template v-if="item.platform"> – {{item.platform}}</template></strong>
            <small>
              <template v-if="item.createdAt">Вход {{sessionDate.format(item.createdAt)}}. </template>
              Действует до {{expiryDate.format(item.expires)}}
            </small>
          </div>
          <span v-if="item.current" class="security-status is-enabled">Текущий сеанс</span>
          <button v-else class="secondary danger" :disabled="loading" :aria-label="'Завершить сеанс: '+item.name+(item.platform?' – '+item.platform:'')" @click="revoke(item)">Завершить</button>
        </li>
      </ul>
    </section>
    <section v-if="state" class="security-block" aria-labelledby="security-totp-title">
      <header class="security-heading">
        <div class="security-title-row">
          <h2 id="security-totp-title">Двухфакторная защита</h2>
          <span class="security-status" :class="{'is-enabled':state.enabled}">{{state.enabled?'Включена':'Выключена'}}</span>
        </div>
        <p>{{state.enabled?'Код из приложения требуется при входе по паролю и через Microsoft.':'Подтверждайте вход одноразовым кодом из приложения.'}}</p>
      </header>
      <div v-if="!state.enabled&&!setup" class="security-actions"><button class="primary" :disabled="loading" @click="beginSetup">Настроить приложение</button></div>
      <div v-if="setup" class="security-setup">
        <p>Добавьте аккаунт в приложении по ключу или ссылке. Выберите TOTP с SHA1, шестью цифрами и периодом 30 секунд.</p>
        <div class="security-value"><span>Ключ настройки</span><code>{{setup.secret}}</code></div>
        <div class="security-value"><span>Ссылка настройки</span><code>{{setup.uri}}</code></div>
        <form @submit.prevent="enable"><label for="enable-code">Код из приложения</label><input id="enable-code" v-model="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required><button class="primary" :disabled="loading">Включить защиту</button></form>
      </div>
      <div v-else-if="state.enabled" class="security-setup">
        <p>Кодов восстановления осталось <strong>{{state.recoveryCount}}</strong>.</p>
        <label for="security-code">Код приложения или восстановления</label><input id="security-code" v-model="code" autocomplete="one-time-code" maxlength="32" required>
        <div class="security-actions"><button class="secondary" :disabled="loading" @click="rotate">Обновить коды</button><button class="secondary danger" :disabled="loading" @click="disable">Отключить защиту</button></div>
      </div>
      <div v-if="recoveryCodes.length" class="recovery-codes" aria-live="polite">
        <div class="security-title-row"><strong>Сохраните коды восстановления</strong><button class="secondary" @click="copyCodes"><Copy :size="16" aria-hidden="true"/>Копировать</button></div>
        <p>Коды показываются один раз. Каждый действует до первого использования.</p>
        <ul class="security-code-list"><li v-for="item in recoveryCodes" :key="item"><code>{{item}}</code></li></ul>
      </div>
    </section>
    <section v-if="state" class="security-block" aria-labelledby="security-recovery-title">
      <header class="security-heading">
        <div class="security-title-row">
          <h2 id="security-recovery-title">Коды сброса пароля</h2>
          <span class="security-status">Осталось {{state.passwordRecoveryCount}}</span>
        </div>
        <p>Сохраните одноразовые коды вне MediaChat, чтобы сбросить забытый пароль. При создании новых кодов старые перестанут работать.</p>
      </header>
      <form class="recovery-issue" @submit.prevent="issuePasswordCodes">
        <label for="recovery-current-password">Текущий пароль</label><input id="recovery-current-password" v-model="currentPassword" type="password" autocomplete="current-password" required>
        <template v-if="state.enabled"><label for="recovery-mfa-code">Код приложения или восстановления</label><input id="recovery-mfa-code" v-model="reauthCode" autocomplete="one-time-code" maxlength="32" required></template>
        <button class="secondary" :disabled="loading">Создать новые коды</button>
      </form>
      <div v-if="passwordRecoveryCodes.length" class="recovery-codes" aria-live="polite">
        <div class="security-title-row"><strong>Сохраните коды сброса пароля</strong><button class="secondary" @click="copyPasswordCodes"><Copy :size="16" aria-hidden="true"/>Копировать</button></div>
        <p>Эти коды показываются один раз.</p>
        <ul class="security-code-list"><li v-for="item in passwordRecoveryCodes" :key="item"><code>{{item}}</code></li></ul>
      </div>
    </section>
  </section>
</template>
<style scoped>
.security-panel {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
  gap: 20px;
}

.security-block {
  display: grid;
  align-content: start;
  min-width: 0;
  gap: 16px;
  padding: clamp(16px, 3vw, 24px);
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--well);
}

.security-sessions,
.security-feedback { grid-column: 1 / -1 }

.security-block h2 {
  margin: 0;
  font-size: 19px;
  font-weight: 600;
}

.security-block p {
  margin: 0;
  color: var(--dim);
}

.security-feedback .error { margin: 0 }

.security-heading,
.security-setup,
.security-setup form,
.recovery-issue,
.recovery-codes,
.security-value {
  display: grid;
  gap: 8px;
}

.security-actions,
.security-title-row,
.security-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}

.security-title-row,
.security-feedback { justify-content: space-between }

.security-title-row h2 { min-width: 0 }

.security-status,
.security-setup label,
.recovery-issue label,
.security-value span {
  color: var(--dim);
  font-size: 13px;
}

.security-status.is-enabled { color: var(--accent) }

.security-setup code,
.recovery-codes code,
.security-setup input,
.recovery-issue input {
  display: block;
  min-width: 0;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--night);
  color: var(--text);
}

.security-setup code,
.recovery-codes code {
  overflow-wrap: anywhere;
  font-size: 13px;
}

.security-setup input,
.recovery-issue input {
  min-height: 44px;
  width: min(100%, 24rem);
  font: inherit;
}

.security-setup input:focus-visible,
.recovery-issue input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.recovery-issue button,
.security-setup form button {
  justify-self: start;
  margin-top: 4px;
}

.security-actions button { text-align: start }

.security-session-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.security-session {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px 12px;
  padding: 12px 0;
  border-top: 1px solid var(--line);
}

.security-session:last-child { padding-bottom: 0 }
.security-session-icon { color: var(--dim) }

.session-meta {
  display: grid;
  gap: 4px;
  overflow-wrap: anywhere;
}

.session-meta small { color: var(--dim) }

.recovery-codes {
  padding-top: 16px;
  border-top: 1px solid var(--line);
}

.security-code-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.security-block .danger { color: #ffb1a8 }

@media (max-width: 760px) {
  .security-panel { grid-template-columns: minmax(0, 1fr) }
}

@media (max-width: 380px) {
  .security-session {
    grid-template-columns: 20px minmax(0, 1fr);
    align-items: start;
  }

  .security-session > :last-child {
    grid-column: 2;
    justify-self: start;
  }
}
</style>
