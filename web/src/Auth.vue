<script setup lang="ts">
import { computed,ref,watch } from 'vue'
import { Info,X,ScanLine } from 'lucide-vue-next'
import { useSite,player } from './store'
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
const forgot=ref(false)
const pending=ref(false)
const authUrl=new URL(location.href)
const mfa=ref(authUrl.searchParams.has('mfa'))
if(mfa.value){authUrl.searchParams.delete('mfa');history.replaceState(null,'',authUrl)}
const mfaCode=ref('')
const recoveryCode=ref(''),recoveryPassword=ref(''),recoveryAgain=ref(''),recoveryNotice=ref('')
watch(signup,()=>{password.value='';error.value=''})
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
        openUser(result)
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
    if(!account){error.value='Профиль не найден. Создайте аккаунт в этой вкладке или откройте демо-профиль.';return}
    site.open(account)
  }
}
function openUser(profile:User){
  site.account=player(profile.name,profile.email,profile.linked,profile.id)
  site.account.look={skin:0,cape:0,wings:0,thin:profile.look.thin}
  site.user=profile
  site.offerLicense=!profile.linked
  site.callbackError=''
  site.page='profile'
}
async function verifyMfa(){
  if(pending.value)return
  pending.value=true;error.value=''
  try{openUser(await post<User>('/api/mfa/verify',{code:mfaCode.value.trim()}));mfa.value=false}
  catch(cause){error.value=errorText(cause)}
  finally{pending.value=false}
}
async function reset(){
  if(!site.online){dialog.value?.close();site.note('В демо-режиме восстановление пароля недоступно.');return}
  if(recoveryPassword.value!==recoveryAgain.value){error.value='Пароли не совпадают.';return}
  if(pending.value)return
  pending.value=true;error.value='';recoveryNotice.value=''
  try{
    await post('/api/password/recovery/reset',{email:email.value.trim().toLowerCase(),code:recoveryCode.value.trim(),password:recoveryPassword.value})
    recoveryNotice.value='Пароль изменен. Войдите с новым паролем и настройте новые коды восстановления.'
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
      <a v-if="site.online&&site.config?.desktop" class="demo online-button" href="/download/MediaChat.exe" download>Скачать MediaChat</a>
      <button v-else-if="!site.online" class="demo" data-action="demo" @click="site.open(site.accounts[0])"><Avatar :look="site.accounts[0].look"/>Демо-профиль</button>
    </header>
    <main><form @submit.prevent="mfa?verifyMfa():submit()" @input="error=''">
      <h1>{{mfa?'Подтвердите вход':linked||(signup&&site.microsoftRegistration)?'Ваш профиль':signup?'Создать аккаунт':'Войти в MediaChat'}}</h1>
      <template v-if="mfa">
        <p>Введите шестизначный код из приложения-аутентификатора или одноразовый код восстановления.</p>
        <label class="mfa-label" for="mfa-code">Код проверки</label>
        <input id="mfa-code" v-model="mfaCode" class="mfa-input" inputmode="numeric" autocomplete="one-time-code" maxlength="32" required>
        <span class="error" role="alert">{{error}}</span>
        <button class="primary" :disabled="pending">{{pending?'Подождите…':'Подтвердить вход'}}</button>
      </template>
      <template v-else>
      <p v-if="linked"><span class="badge"><Microsoft/>Minecraft Java подтверждена в демо</span></p>
      <p v-else-if="signup&&site.microsoftRegistration"><span class="badge"><Microsoft/>Завершите регистрацию через Microsoft</span></p>
      <p v-else>{{signup?'Уже есть аккаунт?':'Впервые здесь?'}}
        <button type="button" class="link" :disabled="pending" @click="site.page=signup?'login':'register'">{{signup?'Войти':'Зарегистрироваться'}}</button>
      </p>
      <p v-if="site.online&&site.deviceCode" class="auth-device">Войдите, чтобы подтвердить вход на устройстве.</p>
      <div v-if="site.startupError||site.configError" class="auth-notice">
        <span class="error" role="alert">{{site.startupError||site.configError}}</span>
        <button type="button" class="link" @click="site.startupError?site.loadSession():site.loadConfig()">Повторить подключение</button>
      </div>
      <span v-if="site.callbackError" class="error auth-notice" role="alert">{{site.callbackError}}</span>
      <Field v-if="signup" v-model="name" kind="nick" label="Игровой ник" placeholder="Ник в сети MediaChat" :autocomplete="site.online?'nickname':undefined"/>
      <Field v-model="email" kind="email" label="Электронная почта" placeholder="player@example.com" :autocomplete="site.online?'email':undefined"/>
      <Field v-model="password" kind="pass" label="Пароль" :placeholder="!site.online||signup?'Минимум 8 символов':undefined"
        :min-length="site.online&&!signup?1:undefined" :autocomplete="site.online?(signup?'new-password':'current-password'):undefined"/>
      <span class="error" role="alert">{{error}}</span>
      <div v-if="!signup" class="forgot"><button class="link" type="button" @click="show(true)">Забыли пароль?</button></div>
      <button class="primary" :disabled="pending">{{pending?'Подождите…':signup?'Создать аккаунт':'Войти'}}</button>
      <template v-if="site.online">
        <template v-if="site.config?.microsoft&&!(signup&&site.microsoftRegistration)">
          <div class="or">или</div>
          <button type="button" class="secondary microsoft" :disabled="pending" @click="site.microsoft('login')"><Microsoft/>Продолжить с Microsoft</button>
        </template>
      </template>
      <div v-else-if="linked" class="forgot"><button type="button" class="link" @click="linked=false">Продолжить без Microsoft</button></div>
      <template v-else>
        <div class="or">или</div>
        <button type="button" class="secondary microsoft" @click="show()"><Microsoft/>Продолжить с Microsoft</button>
      </template>
      </template>
    </form></main>
    <footer>
      <small v-if="!site.online"><Info :size="16"/>Макет сайта. Используйте вымышленные данные.</small>
      <button class="demo" data-action="convert" @click="converter"><ScanLine :size="18"/>Редактор</button>
      <Day/>
    </footer>
    <dialog ref="dialog" aria-labelledby="modal-title">
      <div class="spread"><h2 id="modal-title">{{forgot?'Восстановить пароль':'Вход через Microsoft'}}</h2>
        <button class="icon" aria-label="Закрыть" @click="dialog?.close()"><X/></button></div>
      <form v-if="forgot" @submit.prevent="reset">
        <p>Введите один из заранее сохраненных кодов смены пароля. Адрес почты сам по себе не дает доступ к аккаунту.</p>
        <Field id="recovery-email" kind="email" v-model="email" label="Электронная почта" autocomplete="email"/>
        <label class="recovery-label" for="recovery-code">Одноразовый код восстановления</label>
        <input id="recovery-code" v-model="recoveryCode" class="mfa-input" autocomplete="one-time-code" maxlength="32" required>
        <Field id="recovery-password" kind="pass" v-model="recoveryPassword" label="Новый пароль" autocomplete="new-password" required/>
        <Field id="recovery-confirm" kind="pass" v-model="recoveryAgain" label="Повторите пароль" autocomplete="new-password" required/>
        <span v-if="error" class="error" role="alert">{{error}}</span><p v-if="recoveryNotice" role="status">{{recoveryNotice}}</p>
        <button class="primary" :disabled="pending">{{pending?'Подождите…':'Сменить пароль'}}</button>
      </form>
      <template v-else-if="!site.online">
        <p>Демонстрация проверки лицензии Minecraft Java. Выберите профиль или создайте новый.</p>
        <div class="providers">
          <button v-for="a in site.accounts.filter(a=>a.linked)" :key="a.id" class="secondary" @click="site.open(a)"><Microsoft/>{{a.name}}</button>
          <button class="primary" @click="register">Новый профиль</button>
        </div>
      </template>
    </dialog>
  </div>
</template>
<style scoped>
.mfa-label{display:block;margin:2px 0 -7px;color:var(--text);font-size:14px;font-weight:600}
.mfa-input{min-height:48px;width:100%;padding:11px 14px;border:1px solid var(--line);border-radius:11px;background:var(--well);color:var(--text);font:inherit;letter-spacing:.08em}
.mfa-input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style>
