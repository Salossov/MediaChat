<script setup lang="ts">
import {onMounted,ref} from 'vue'
import {Copy,RefreshCw,ShieldCheck,Smartphone,Monitor,LogOut,KeyRound} from 'lucide-vue-next'
import {errorText,get,post} from './api'
import {useSite} from './store'

type SessionInfo={id:string,current:boolean,kind:string,expires:number,createdAt:number|null}
type State={enabled:boolean,recoveryCount:number,passwordRecoveryCount:number,sessions:SessionInfo[]}
const site=useSite()
const state=ref<State|null>(null),loading=ref(false),error=ref(''),code=ref(''),setup=ref<{secret:string,uri:string}|null>(null)
const recoveryCodes=ref<string[]>([])
const passwordRecoveryCodes=ref<string[]>([])
const currentPassword=ref(''),reauthCode=ref('')
const copied=ref(false)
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
  try{await navigator.clipboard.writeText(recoveryCodes.value.join('\n'));copied.value=true;site.note('Коды восстановления скопированы')}
  catch{error.value='Не удалось скопировать коды. Выделите их и скопируйте вручную.'}
}
async function copyPasswordCodes(){
  try{await navigator.clipboard.writeText(passwordRecoveryCodes.value.join('\n'));copied.value=true;site.note('Коды смены пароля скопированы')}
  catch{error.value='Не удалось скопировать коды. Выделите их и сохраните отдельно.'}
}
function date(value:number|null){return value?new Date(value).toLocaleString():'Дата не сохранена'}
onMounted(refresh)
</script>
<template>
  <section class="security-panel info" aria-label="Безопасность аккаунта">
    <div class="group security-block">
      <div class="spread"><div><h2>Двухфакторная защита</h2><p>{{state?.enabled?'Код из приложения нужен при входе по паролю и через Microsoft.':'Добавьте проверку через приложение-аутентификатор.'}}</p></div><span class="badge"><ShieldCheck :size="17"/>{{state?.enabled?'Включена':'Не включена'}}</span></div>
      <div v-if="!state?.enabled&&!setup" class="security-actions"><button class="primary" :disabled="loading" @click="beginSetup">Настроить приложение</button></div>
      <div v-if="setup" class="security-setup">
        <p>Добавьте аккаунт в приложении по ключу ниже. Тип: TOTP, SHA1, 6 цифр, период 30 секунд.</p>
        <label for="totp-secret">Ключ настройки</label><code id="totp-secret">{{setup.secret}}</code>
        <label for="totp-uri">Ссылка настройки</label><code id="totp-uri">{{setup.uri}}</code>
        <form @submit.prevent="enable"><label for="enable-code">Код из приложения</label><input id="enable-code" v-model="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required><button class="primary" :disabled="loading">Включить защиту</button></form>
      </div>
      <div v-else-if="state?.enabled" class="security-setup">
        <p>Осталось кодов восстановления: <strong>{{state.recoveryCount}}</strong>. Каждый код срабатывает один раз.</p>
        <label for="security-code">Код приложения или восстановления</label><input id="security-code" v-model="code" autocomplete="one-time-code" maxlength="32" required>
        <div class="security-actions"><button class="secondary" :disabled="loading" @click="rotate">Создать новые коды восстановления</button><button class="secondary danger" :disabled="loading" @click="disable">Отключить защиту</button></div>
      </div>
      <div v-if="recoveryCodes.length" class="recovery-codes" aria-live="polite">
        <div class="spread"><strong>Сохраните коды восстановления</strong><button class="secondary" @click="copyCodes"><Copy :size="16"/>{{copied?'Скопировано':'Копировать'}}</button></div>
        <p>Эти коды показаны только сейчас. Храните их отдельно от пароля.</p>
        <code v-for="item in recoveryCodes" :key="item">{{item}}</code>
      </div>
    </div>
    <div class="group security-block">
      <div class="spread"><div><h2>Коды смены забытого пароля</h2><p>Коды выдаются только после повторного подтверждения пароля и двухфакторной проверки.</p></div><span class="badge"><KeyRound :size="17"/>Осталось: {{state?.passwordRecoveryCount??0}}</span></div>
      <p class="offline-prompt">Сохраните новые коды вне MediaChat: в офлайн-хранилище или распечатайте и уберите в безопасное место. Каждый код можно использовать один раз. При повторной выдаче старые коды перестанут работать.</p>
      <form class="recovery-issue" @submit.prevent="issuePasswordCodes">
        <label for="recovery-current-password">Текущий пароль</label><input id="recovery-current-password" v-model="currentPassword" type="password" autocomplete="current-password" required>
        <template v-if="state?.enabled"><label for="recovery-mfa-code">Код приложения или MFA восстановления</label><input id="recovery-mfa-code" v-model="reauthCode" autocomplete="one-time-code" maxlength="32" required></template>
        <button class="secondary" :disabled="loading"><KeyRound :size="16"/>Выдать новые коды</button>
      </form>
      <div v-if="passwordRecoveryCodes.length" class="recovery-codes" aria-live="polite">
        <div class="spread"><strong>Сохраните эти коды сейчас</strong><button class="secondary" @click="copyPasswordCodes"><Copy :size="16"/>Копировать</button></div>
        <p>Показаны только один раз. Не оставляйте их в этом окне, снимках экрана или общих заметках.</p>
        <code v-for="item in passwordRecoveryCodes" :key="item">{{item}}</code>
      </div>
    </div>
    <div class="group security-block">
      <div><h2>Активные сеансы</h2><p>Завершите сеанс, если вы больше не используете это устройство.</p></div>
      <p v-if="loading&&!state" role="status">Загружаем сеансы…</p>
      <p v-else-if="!state?.sessions.length">Активных сеансов нет.</p>
      <div v-for="item in state?.sessions||[]" :key="item.id" class="security-session">
        <component :is="item.kind==='web'?Monitor:Smartphone" :size="20" aria-hidden="true"/>
        <div class="session-meta"><strong>{{item.kind==='web'?'Браузер':item.kind==='game'?'Minecraft':'Приложение MediaChat'}}</strong><small>{{item.current?'Текущий сеанс':date(item.createdAt)}} · до {{new Date(item.expires).toLocaleDateString()}}</small></div>
        <span v-if="item.current" class="badge">Текущий</span>
        <button v-else class="secondary danger" :disabled="loading" :aria-label="'Завершить сеанс: '+item.kind" @click="revoke(item)"><LogOut :size="16"/>Завершить</button>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{error}}</p>
    <button v-if="error" type="button" class="link" @click="refresh"><RefreshCw :size="16"/>Повторить</button>
  </section>
</template>
<style scoped>
.security-panel{gap:18px}
.security-block{display:grid;gap:14px}
.security-block h2{margin:0;font-size:19px}
.security-block p{margin:6px 0 0;color:var(--dim)}
.security-actions{display:flex;flex-wrap:wrap;gap:9px}
.security-setup{display:grid;gap:9px}
.security-setup label{margin-top:5px;color:var(--dim);font-size:13px}
.security-setup code,.recovery-codes code{display:block;max-width:100%;overflow-wrap:anywhere;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--night);color:var(--text);font-size:13px}
.security-setup input{min-height:42px;width:min(100%,260px);padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--night);color:var(--text);font:inherit}
.security-setup form{display:grid;justify-items:start;gap:10px;margin-top:8px}
.recovery-issue{display:grid;justify-items:start;gap:9px}.recovery-issue label{margin-top:5px;color:var(--dim);font-size:13px}.recovery-issue input{min-height:42px;width:min(100%,320px);padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--night);color:var(--text);font:inherit}.offline-prompt{padding:10px 12px;border-left:3px solid var(--accent);background:var(--night);border-radius:8px}
.security-setup button,.security-actions button,.recovery-codes button{min-height:40px;padding:8px 13px;border-radius:10px;font:inherit;cursor:pointer}
.security-session{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid var(--line)}
.session-meta{display:grid;flex:1;min-width:0;gap:4px}.session-meta small{color:var(--dim);overflow-wrap:anywhere}
.recovery-codes{display:grid;gap:8px;padding-top:14px;border-top:1px solid var(--line)}
.recovery-codes p{margin:0 0 5px}
.danger{color:#ffb1a8!important}
@media(max-width:540px){.security-session{align-items:flex-start;flex-wrap:wrap}.session-meta{flex-basis:calc(100% - 36px)}.security-session>.secondary{margin-left:32px}}
</style>
