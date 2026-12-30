<script setup lang="ts">
import {ref} from 'vue'
import { UserRound, Mail, LockKeyhole, Eye, EyeOff } from 'lucide-vue-next'
import { useSite } from './store'
const site=useSite()
const props=defineProps<{kind:'nick'|'email'|'pass', label:string, placeholder?:string, id?:string, autocomplete?:string, minLength?:number}>()
const model=defineModel<string>({required:true})
const shown=ref(false)
</script>
<template>
  <div class="field">
    <span><label :for="id||kind">{{ label }}</label></span>
    <div class="input">
      <component :is="{nick:UserRound,email:Mail,pass:LockKeyhole}[props.kind]" :size="18" aria-hidden="true"/>
      <input :id="id||kind" v-model="model" :type="kind==='pass'&&!shown?'password':kind==='email'?'email':'text'"
        :placeholder="placeholder" :maxlength="kind==='nick'?16:128" :minlength="minLength??(kind==='pass'?8:kind==='nick'?3:1)"
        :pattern="kind==='nick'?'[A-Za-z0-9_]{3,16}':undefined" :title="kind==='nick'?site.t('От 3 до 16 латинских букв, цифр или знаков _','3 to 16 Latin letters, digits, or underscores'):undefined"
        :autocomplete="autocomplete||'off'" autocapitalize="off" spellcheck="false" required>
      <button v-if="kind==='pass'" type="button" :aria-label="shown?site.t('Скрыть пароль','Hide password'):site.t('Показать пароль','Show password')" @click="shown=!shown">
        <component :is="shown?EyeOff:Eye" :size="18" aria-hidden="true"/>
      </button>
    </div>
  </div>
</template>
