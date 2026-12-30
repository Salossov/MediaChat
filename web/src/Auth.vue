<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Info, X, ScanLine } from 'lucide-vue-next'
import { useSite, player } from './store'
import { errorText, post, type User } from './api'
import Brand from './Brand.vue'
import Day from './Day.vue'
import Microsoft from './Microsoft.vue'
import Field from './Field.vue'
import Avatar from './Avatar.vue'

const site=useSite()
const signup=computed(()=>site.page==='register')
const linked=ref(false)
const name=ref(''),email=ref(''),password=ref(''),error=ref('')
const dialog=ref<HTMLDialogElement>()
const noticeDialog=ref<HTMLDialogElement>()
const forgot=ref(false)
const pending=ref(false)
const authUrl=new URL(location.href)
const mfa=ref(authUrl.searchParams.has('mfa'))
if(mfa.value){authUrl.searchParams.delete('mfa');history.replaceState(null,'',authUrl)}
const mfaCode=ref('')
const recoveryCode=ref(''),recoveryPassword=ref(''),recoveryAgain=ref(''),recoveryNotice=ref('')
watch(signup,()=>{password.value='';error.value=''})

const modalNotice=computed(()=>site.startupError||site.configError||site.callbackError)
watch([modalNotice,noticeDialog],async([msg,el])=>{
  if(!el)return
  await nextTick()
  if(msg&&!el.open)el.showModal()
  else if(!msg&&el.open)el.close()
},{immediate:true})

function closeModalNotice(){
  if(site.callbackError)site.callbackError=''
  else if(site.startupError)site.startupError=''
  else if(site.configError)site.configError=''
}
function retryModalNotice(){
  if(site.startupError)void site.loadSession()
  else if(site.configError)void site.loadConfig()
}

function show(reset=false){
  forgot.value=reset
  recoveryNotice.value='';error.value=''
  dialog.value?.showModal()
}
async function submit(){
  if(pending.value)return
  const address=email.value.trim().toLowerCase()
  if(site.online){
    pending.value=true
    error.value=''
    try{
      if(signup.value)await site.authenticate({email:address,password:password.value,name:name.value.trim()})
      else{
        const result=await post<User|{mfa:true}>('/api/login',{email:address,password:password.value})
        if('mfa' in result){mfa.value=true;password.value='';return}
        await openUser(result)
      }
    }catch(cause){error.value=errorText(cause)}
    finally{pending.value=false}
    return
  }
  if(signup.value){
    error.value=site.conflict(name.value,address)
    if(error.value)return
    const account=player(name.value,address,linked.value)
    site.accounts.push(account)
    site.open(account)
  }else{
    const account=site.accounts.find(a=>a.email.toLowerCase()===address)
    if(!account){error.value=site.t('Профиль не найден. Создайте аккаунт или откройте демо-профиль.','Profile not found. Create an account or open the demo profile.');return}
    site.open(account)
  }
}
async function openUser(profile:User){
  site.callbackError=''
  await site.openOnline(profile)
  if(!site.deviceCode)site.page='profile'
}
async function verifyMfa(){
  if(pending.value)return
  pending.value=true;error.value=''
  try{await openUser(await post<User>('/api/mfa/verify',{code:mfaCode.value.trim()}));mfa.value=false}
  catch(cause){error.value=errorText(cause)}
  finally{pending.value=false}
}
async function reset(){
  if(!site.online){dialog.value?.close();site.note(site.t('В демо-режиме восстановление пароля недоступно.','Password recovery is unavailable in demo mode.'));return}
  if(recoveryPassword.value!==recoveryAgain.value){error.value=site.t('Пароли не совпадают.','Passwords do not match.');return}
  if(pending.value)return
  pending.value=true;error.value='';recoveryNotice.value=''
  try{
    await post('/api/password/recovery/reset',{email:email.value.trim().toLowerCase(),code:recoveryCode.value.trim(),password:recoveryPassword.value})
    recoveryNotice.value=site.t('Пароль изменен. Войдите с новым паролем и создайте новые коды восстановления.','Password updated. Sign in with your new password and generate new recovery codes.')
    recoveryCode.value='';recoveryPassword.value='';recoveryAgain.value=''
  }catch(cause){error.value=errorText(cause)}
  finally{pending.value=false}
}
function register(){
  dialog.value?.close()
  site.page='register'
  linked.value=true
}
function converter(){
  if(site.online)site.page='converter'
  else site.open(site.accounts[0],'converter')
}
</script>
<template>
  <div class="auth">
    <div class="landscape"></div>
    <header class="top">
      <Brand/>
      <button v-if="!site.online" class="demo" data-action="demo" @click="site.open(site.accounts[0])"><Avatar :look="site.accounts[0].look"/>{{site.t('Демо-профиль','Demo profile')}}</button>
    </header>
    <main><form @submit.prevent="mfa?verifyMfa():submit()" @input="error=''">
      <h1>{{mfa?site.t('Подтвердите вход','Verify sign-in'):linked||(signup&&site.microsoftRegistration)?site.t('Ваш профиль','Your profile'):signup?site.t('Создать аккаунт','Create account'):site.t('Войти в MediaChat','Sign in to MediaChat')}}</h1>
      <template v-if="mfa">
        <p>{{site.t('Введите шестизначный код из приложения-аутентификатора или код восстановления.','Enter the six-digit code from your authenticator app or a recovery code.')}}</p>
        <label class="mfa-label" for="mfa-code">{{site.t('Код проверки','Verification code')}}</label>
        <input id="mfa-code" v-model="mfaCode" class="mfa-input" inputmode="numeric" autocomplete="one-time-code" maxlength="32" required>
        <span class="error" role="alert">{{error}}</span>
        <button class="primary" :disabled="pending">{{pending?site.t('Подождите','Please wait'):site.t('Подтвердить вход','Verify sign-in')}}</button>
      </template>
      <template v-else>
      <p v-if="linked"><span class="badge"><Microsoft/>{{site.t('Minecraft Java подтверждена в демо','Minecraft Java verified in demo')}}</span></p>
      <p v-else-if="signup&&site.microsoftRegistration"><span class="badge"><Microsoft/>{{site.t('Завершите регистрацию через Microsoft','Finish registration with Microsoft')}}</span></p>
      <p v-else>{{signup?site.t('Уже есть аккаунт?','Already have an account?'):site.t('Впервые здесь?','New here?')}}
        <button type="button" class="link" :disabled="pending" @click="site.page=signup?'login':'register'">{{signup?site.t('Войти','Sign in'):site.t('Зарегистрироваться','Create account')}}</button>
      </p>
      <p v-if="site.online&&site.deviceCode" class="auth-device">{{site.t('Войдите, чтобы подтвердить вход на устройстве.','Sign in to approve the device request.')}}</p>
      <Field v-if="signup" v-model="name" kind="nick" :label="site.t('Игровой ник','Player name')" placeholder="Player_Name" :autocomplete="site.online?'nickname':undefined"/>
      <Field v-model="email" kind="email" :label="site.t('Электронная почта','Email')" placeholder="player@example.com" :autocomplete="site.online?'email':undefined"/>
      <Field v-model="password" kind="pass" :label="site.t('Пароль','Password')" :placeholder="!site.online||signup?site.t('Минимум 8 символов','At least 8 characters'):undefined"
        :min-length="site.online&&!signup?1:undefined" :autocomplete="site.online?(signup?'new-password':'current-password'):undefined"/>
      <span class="error" role="alert">{{error}}</span>
      <div v-if="!signup" class="forgot"><button class="link" type="button" @click="show(true)">{{site.t('Забыли пароль?','Forgot password?')}}</button></div>
      <button class="primary" :disabled="pending">{{pending?site.t('Подождите','Please wait'):signup?site.t('Создать аккаунт','Create account'):site.t('Войти','Sign in')}}</button>
      <template v-if="site.online">
        <template v-if="site.config?.microsoft&&!(signup&&site.microsoftRegistration)">
          <div class="or">{{site.t('или','or')}}</div>
          <button type="button" class="secondary microsoft" :disabled="pending" @click="site.microsoft('login')"><Microsoft/>{{site.t('Продолжить с Microsoft','Continue with Microsoft')}}</button>
        </template>
      </template>
      <div v-else-if="linked" class="forgot"><button type="button" class="link" @click="linked=false">{{site.t('Продолжить без Microsoft','Continue without Microsoft')}}</button></div>
      <template v-else>
        <div class="or">{{site.t('или','or')}}</div>
        <button type="button" class="secondary microsoft" @click="show()"><Microsoft/>{{site.t('Продолжить с Microsoft','Continue with Microsoft')}}</button>
      </template>
      </template>
    </form></main>
    <footer>
      <small v-if="!site.online"><Info :size="16" aria-hidden="true"/>{{site.t('Макет сайта. Используйте вымышленные данные.','Demo site. Use placeholder data.')}}</small>
      <button class="demo" data-action="convert" @click="converter"><ScanLine :size="18" aria-hidden="true"/>{{site.t('Редактор','Editor')}}</button>
      <div class="shell-prefs" role="group" :aria-label="site.t('Язык и тема','Language and theme')">
        <button type="button" class="pref-btn" :aria-label="site.t('Switch to English','Переключить на русский')" :title="site.t('English','Русский')" @click="site.toggleLocale()">
          {{site.locale==='ru'?'EN':'RU'}}
        </button>
        <Day/>
      </div>
    </footer>
    <dialog ref="noticeDialog" class="modal-dialog" role="alertdialog" aria-labelledby="auth-notice-title" aria-describedby="auth-notice-body" @cancel.prevent="closeModalNotice">
      <div class="modal-dialog-head">
        <h2 id="auth-notice-title">{{site.callbackError?site.t('Вход через Microsoft','Microsoft sign-in'):site.t('Ошибка подключения','Connection error')}}</h2>
        <button type="button" class="icon" :aria-label="site.t('Закрыть','Close')" @click="closeModalNotice"><X :size="18" aria-hidden="true"/></button>
      </div>
      <p id="auth-notice-body" class="error">{{modalNotice}}</p>
      <div class="actions">
        <button type="button" class="secondary" @click="closeModalNotice">{{site.t('Закрыть','Close')}}</button>
        <button v-if="site.startupError||site.configError" type="button" class="primary" @click="retryModalNotice">{{site.t('Повторить','Retry')}}</button>
      </div>
    </dialog>
    <dialog ref="dialog" class="modal-dialog" aria-labelledby="modal-title">
      <div class="spread"><h2 id="modal-title">{{forgot?site.t('Восстановить пароль','Reset password'):site.t('Вход через Microsoft','Microsoft sign-in')}}</h2>
        <button type="button" class="icon" :aria-label="site.t('Закрыть','Close')" @click="dialog?.close()"><X :size="18" aria-hidden="true"/></button></div>
      <form v-if="forgot" @submit.prevent="reset">
        <p>{{site.t('Введите один из заранее сохраненных кодов смены пароля.','Enter one of your saved password recovery codes.')}}</p>
        <Field id="recovery-email" kind="email" v-model="email" :label="site.t('Электронная почта','Email')" autocomplete="email"/>
        <label class="recovery-label" for="recovery-code">{{site.t('Код восстановления','Recovery code')}}</label>
        <input id="recovery-code" v-model="recoveryCode" class="mfa-input" autocomplete="one-time-code" maxlength="32" required>
        <Field id="recovery-password" kind="pass" v-model="recoveryPassword" :label="site.t('Новый пароль','New password')" autocomplete="new-password" required/>
        <Field id="recovery-confirm" kind="pass" v-model="recoveryAgain" :label="site.t('Повторите пароль','Repeat password')" autocomplete="new-password" required/>
        <span v-if="error" class="error" role="alert">{{error}}</span><p v-if="recoveryNotice" role="status">{{recoveryNotice}}</p>
        <button class="primary" :disabled="pending">{{pending?site.t('Подождите','Please wait'):site.t('Сменить пароль','Change password')}}</button>
      </form>
      <template v-else-if="!site.online">
        <p>{{site.t('Демонстрация проверки лицензии Minecraft Java. Выберите профиль или создайте новый.','Minecraft Java license demo. Pick a profile or create a new one.')}}</p>
        <div class="providers">
          <button v-for="a in site.accounts.filter(a=>a.linked)" :key="a.id" class="secondary" @click="site.open(a)"><Microsoft/>{{a.name}}</button>
          <button class="primary" @click="register">{{site.t('Новый профиль','New profile')}}</button>
        </div>
      </template>
    </dialog>
  </div>
</template>
<style scoped>
.mfa-label,.recovery-label{display:block;margin:8px 0 -4px;color:var(--text);font-size:14px;font-weight:500}
.mfa-input{min-height:46px;width:100%;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--well);color:var(--text);font:inherit;letter-spacing:.08em}
.mfa-input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.auth footer .shell-prefs{margin-left:auto}
</style>
