<script setup lang="ts">
import {onUnmounted,ref} from 'vue'
import {errorText,post,type User} from './api'
import {useSite} from './store'

type Challenge={userCode:string,verificationUrl:string,intervalSeconds:number,expiresIn:number}
type PollResult={pending:true,intervalSeconds:number}|{pending:false,user:User}
const site=useSite()
const dialog=ref<HTMLDialogElement|null>(null)
const challenge=ref<Challenge|null>(null)
const error=ref(''),loading=ref(false),copied=ref(false)
let timer:number|undefined
let flow=0

function closeFlow(){
  flow++
  window.clearTimeout(timer)
  challenge.value=null
  loading.value=false
}
onUnmounted(closeFlow)

async function poll(expected:number,userId:string){
  try{
    const result=await post<PollResult>('/api/microsoft/device/poll')
    if(flow!==expected||site.user?.id!==userId)return
    if(result.pending){
      timer=window.setTimeout(()=>void poll(expected,userId),result.intervalSeconds*1000)
      return
    }
    site.updateUser(result.user)
    site.callbackError=''
    site.note(site.t('Аккаунт Microsoft привязан','Microsoft account linked'))
    void site.restoreLook()
    dialog.value?.close()
  }catch(cause){
    if(flow!==expected)return
    challenge.value=null
    error.value=errorText(cause)
  }
}

async function start(){
  const userId=site.user?.id
  if(loading.value||!userId)return
  const expected=++flow
  if(!dialog.value?.open)dialog.value?.showModal()
  loading.value=true
  challenge.value=null
  copied.value=false
  error.value=''
  try{
    const result=await post<Challenge>('/api/microsoft/device/start')
    if(flow!==expected||site.user?.id!==userId)return
    challenge.value=result
    timer=window.setTimeout(()=>void poll(expected,userId),result.intervalSeconds*1000)
  }catch(cause){if(flow===expected)error.value=errorText(cause)}
  finally{if(flow===expected)loading.value=false}
}

async function copyCode(){
  const code=challenge.value?.userCode
  if(!code)return
  try{
    await navigator.clipboard.writeText(code)
    copied.value=true
  }catch{copied.value=false}
}
</script>

<template>
  <button type="button" class="secondary" @click="start">{{site.t('Привязать по коду','Link with code')}}</button>
  <Teleport to="body">
    <dialog ref="dialog" class="modal-dialog" :aria-labelledby="'ms-device-title'" @close="closeFlow">
      <h2 id="ms-device-title">{{site.t('Привязка Microsoft по коду','Link Microsoft with code')}}</h2>
      <p v-if="loading" role="status">{{site.t('Получаем код Microsoft','Requesting Microsoft code')}}</p>
      <template v-if="challenge">
        <p>{{site.t('Откройте страницу Microsoft, введите код и подтвердите вход. Оставьте это окно открытым.','Open Microsoft, enter this code, and approve sign-in. Keep this window open.')}}</p>
        <p><code class="device-code">{{ challenge.userCode }}</code></p>
        <div class="notice-actions">
          <a class="primary savefile" :href="challenge.verificationUrl" target="_blank" rel="noopener noreferrer">{{site.t('Открыть Microsoft','Open Microsoft')}}</a>
          <button type="button" class="secondary" @click="copyCode">{{ copied?site.t('Скопировано','Copied'):site.t('Копировать код','Copy code') }}</button>
        </div>
        <p role="status">{{site.t('Ждем подтверждения Microsoft','Waiting for Microsoft approval')}}</p>
      </template>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button type="button" class="secondary" @click="dialog?.close()">{{site.t('Закрыть','Close')}}</button>
        <button v-if="error" type="button" class="primary" @click="start">{{site.t('Запросить код','Request code')}}</button>
      </div>
    </dialog>
  </Teleport>
</template>
