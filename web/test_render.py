"""Runs a small multi-track edit through the packaged FFmpeg worker."""
import base64
import json
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


root = Path(__file__).resolve().parent
html = root.parent / 'build' / 'MediaChat.html'
script = """async files => {
  const toFile = (name, data, type) => new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name, {type})
  const video = toFile('video.mp4', files.video, 'video/mp4')
  const sound = toFile('sound.wav', files.sound, 'audio/wav')
  const image = new File([await createImageBitmap(new Blob([Uint8Array.from(atob(files.image), c => c.charCodeAt(0))], {type:'image/png'}))
    .then(bitmap => { const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); const ctx = canvas.getContext('2d'); ctx.drawImage(bitmap, 0, 0); bitmap.close(); return canvas.convertToBlob() })], 'still.png', {type:'image/png'})
  const canvas = new OffscreenCanvas(160, 90)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'rgba(255,255,255,.55)'
  ctx.fillRect(8, 8, 144, 74)
  ctx.fillStyle = '#c00020'
  ctx.font = 'bold 32px sans-serif'
  ctx.fillText('TEST', 22, 56)
  const overlay = new File([await canvas.convertToBlob()], 'overlay.png', {type:'image/png'})
  const worker = new Worker(URL.createObjectURL(new Blob([globalThis.mediaWorkerSource], {type:'text/javascript'})))
  const render = job => new Promise((resolve, reject) => {
    worker.onmessage = ({data}) => data.failure ? reject(Error(data.failure)) : data.result ? resolve(data.result) : null
    worker.onerror = e => reject(Error(e.message))
    worker.postMessage(job)
  })
  const output = await render({renderProject:{width:160,height:90,fps:10,
    clips:[
      {file:video,kind:'video',at:0,start:0,duration:1,speed:1,volume:.4,zoom:1,x:0,y:0,rotation:0,flip:false,fill:true,brightness:1,contrast:1,saturation:1},
      {file:image,kind:'image',at:1,start:0,duration:.5,speed:1,volume:0,zoom:1,x:0,y:0,rotation:0,flip:false,fill:false,brightness:1,contrast:1,saturation:1}
    ],
    audio:[{file:sound,at:.5,start:0,duration:.5,volume:.3}],
    overlays:[{file:overlay,at:.25,duration:.5}]}})
  const proxy = await render({proxyMedia:video})
  worker.terminate()
  return {
    type:output.type,
    bytes:await output.arrayBuffer().then(buffer=>Array.from(new Uint8Array(buffer))),
    proxyBytes:await proxy.arrayBuffer().then(buffer=>Array.from(new Uint8Array(buffer)))
  }
}"""


def main():
    with TemporaryDirectory() as temp:
        folder = Path(temp)
        video, sound, still = folder / 'video.mp4', folder / 'sound.wav', folder / 'still.png'
        run(['ffmpeg','-y','-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=10:duration=1',
             '-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1',
             '-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',str(video)],check=True)
        run(['ffmpeg','-y','-v','error','-f','lavfi','-i','sine=frequency=660:sample_rate=48000:duration=1',
             '-c:a','pcm_s16le',str(sound)],check=True)
        run(['ffmpeg','-y','-v','error','-f','lavfi','-i','color=c=blue:s=160x90:d=1',
             '-frames:v','1',str(still)],check=True)
        fixture = {name:base64.b64encode(path.read_bytes()).decode() for name,path in
                   [('video',video),('sound',sound),('image',still)]}
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel='chrome',headless=True)
            page = browser.new_page()
            page.goto(html.as_uri())
            output = page.evaluate(script,fixture)
            browser.close()
        result = folder / 'rendered.mp4'
        result.write_bytes(bytes(output['bytes']))
        meta = run(['ffprobe','-v','error','-show_entries','format=duration:stream=codec_name,codec_type,width,height',
                    '-of','json',str(result)],check=True,capture_output=True,text=True)
        data = json.loads(meta.stdout)
        assert output['type']=='video/mp4', output['type']
        assert any(s.get('codec_type')=='video' and s['width']==160 and s['height']==90 and s['codec_name']=='h264' for s in data['streams']), data
        assert any(s.get('codec_type')=='audio' and s['codec_name']=='aac' for s in data['streams']), data
        assert abs(float(data['format']['duration'])-1.5)<.2, data
        proxy = folder / 'proxy.mp4'
        proxy.write_bytes(bytes(output['proxyBytes']))
        check = run(['ffprobe','-v','error','-show_entries','stream=codec_name,codec_type','-of','json',str(proxy)],
                    check=True,capture_output=True,text=True)
        proxy_streams = json.loads(check.stdout)['streams']
        assert any(s.get('codec_type')=='video' and s['codec_name']=='h264' for s in proxy_streams), proxy_streams
        assert any(s.get('codec_type')=='audio' and s['codec_name']=='aac' for s in proxy_streams), proxy_streams
        print('multi-clip H.264 + AAC + PNG overlay and MP4 proxy passed', data['format']['duration'])


if __name__ == '__main__':
    main()
