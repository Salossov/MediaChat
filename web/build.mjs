import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import ts from 'typescript'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
await build({
  configFile:false,plugins:[vue(),tailwindcss()],
  define:{'process.env.NODE_ENV':'"production"'},
  build:{outDir:'generated/site',lib:{entry:'src/main.ts',name:'MediaChat',formats:['iife'],
    fileName:()=> 'app.js',cssFileName:'app'}}
})
const text = path => readFileSync(path, 'utf8')
const packed = path => gzipSync(readFileSync(path), {level: 6}).toString('base64')
const ff = 'node_modules/@ffmpeg/core/dist/umd/ffmpeg-core'
const av = 'node_modules/@jsquash/avif/codec/enc/avif_enc'
const handler=ts.transpileModule(text('media-worker.ts'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}
}).outputText
const worker = [
  text(ff+'.js'), text(av+'.js').replaceAll("import.meta.url","self.location.href").replace("export default Module;",""), handler,
  'const ffData="'+packed(ff+'.wasm')+'", avData="'+packed(av+'.wasm')+'"'
].join('\n')
const payload='globalThis.mediaWorkerSource='+JSON.stringify(worker).replaceAll('<','\\u003c')+';'
mkdirSync('generated',{recursive:true})
mkdirSync('../build',{recursive:true})
writeFileSync('generated/codecs.js',payload)
const html=text('index.html')
  .replace('<!-- offline-codecs -->',()=>'<script>'+payload+'</script>')
  .replace("connect-src 'self' blob:",'connect-src blob:')
  .replace("script-src 'self' 'wasm-unsafe-eval'","script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
  .replace(/<link rel="stylesheet" href="(.+?)">/g,(_,path)=>'<style>'+text(path)+'</style>')
  .replace(/<script src="(.+?)"><\/script>/g,(_,path)=>'<script>'+text(path).replaceAll('</script','<\\/script')+'</script>')
writeFileSync('../build/MediaChat.html',html)
console.log('Offline site built in build/MediaChat.html')
