import { createApp } from 'vue'
import { createPinia } from 'pinia'
import '../style.css'
import App from './App.vue'
import './font.css'
import './theme.css'

createApp(App).use(createPinia()).mount('#app')
