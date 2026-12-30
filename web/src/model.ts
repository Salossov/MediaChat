export type Part = 'skin' | 'cape' | 'wings'
export type Custom = { image: ImageBitmap, name: string, source?: string }
export type Look = Record<Part,number | Custom> & { thin: boolean }
type Point = [number,number,number]
type Texture = ImageBitmap | HTMLCanvasElement
export const Wardrobe = (() => {
  const skins = [
    ['Руна','#593535','#ad5935','#f5b888','#89dfca','#3b6c71','#243144'],
    ['Скай','#2b2949','#5a528d','#ebb696','#dcadff','#715791','#292447'],
    ['Тимбер','#713e24','#c78549','#d08a60','#fcd785','#467253','#393446'],
    ['Норд','#4b4d70','#babce6','#f3c7aa','#9dd2ff','#495576','#272946']
  ]
  const cloth = [
    ['Снять'],['Прилив','#112237','#185475','#2fbeb1','#b9ffee'],
    ['Аметист','#2d183f','#613486','#c387ff','#ffedf9'],
    ['Янтарь','#481d29','#ad3827','#ff912e','#ffef99']
  ]
  const cape = ['2222222222','2111111112','1100330011','1003223001','0032112300','0321001230','3210330123','0321001230','0032112300','1003223001','1100330011','2110000112','2211001122','0322112230','0033223300','0000330000']
  const surface = (w:number,h:number) => {
    const canvas = document.createElement('canvas')
    canvas.width=w
    canvas.height=h
    const g=canvas.getContext('2d')!
    g.imageSmoothingEnabled=false
    return g
  }
  function skin(index:number,thin:boolean) {
    const g=surface(64,64)
    const [,shadow,hair,face,accent,coat,boots]=skins[index]
    const rect=(x:number,y:number,w:number,h:number,c:string)=>{g.fillStyle=c; g.fillRect(x,y,w,h)}
    rect(0,0,32,16,shadow)
    for(let i=0;i<32;i++) rect(i,0,1,7+(i*19%5),hair)
    rect(8,8,8,8,face)
    for(let i=0;i<8;i++){
      const n=[6,3,2,2,1,2,3,5][i]
      rect(8+i,8,1,n,shadow)
      rect(8+i,8,1,n-1,hair)
    }
    for (let x of [9,13]){
      rect(x,12,2,1,'#fff6ed')
      rect(x===9?10:13,12,1,2,'#26233a')
      rect(x===9?10:13,13,1,1,coat)
    }
    rect(11,14,2,1,'#b96050')
    rect(10,9,1,1,'#f9b763')
    for(let x of [4,19]) rect(x,12,2,2,face)
    rect(0,16,56,16,boots)
    rect(16,16,24,16,coat)
    rect(20,20,8,9,boots)
    rect(23,20,2,9,accent)
    rect(16,29,24,2,shadow)
    rect(23,29,2,2,'#ffcb71')
    rect(16,19,24,3,accent)
    rect(25,21,2,5,accent)
    for(const [x,y] of [[0,16],[16,48]]){
      rect(x,y,16,16,boots)
      rect(x,y+5,16,4,coat)
      rect(x,y+12,16,1,shadow)
      rect(x+4,y+11,2,1,accent)
    }
    for(const [x,y] of [[40,16],[32,48]]){
      rect(x,y,thin?14:16,16,coat)
      rect(x,y+6,thin?14:16,1,accent)
      rect(x,y+11,thin?14:16,2,boots)
      rect(x,y+13,thin?14:16,3,face)
    }
    if(index===1){
      rect(32,0,32,11,hair)
      rect(40,10,8,1,accent)
      rect(40,11,1,5,shadow)
      rect(47,11,1,5,shadow)
      rect(20,36,8,1,accent)
      rect(21,37,2,5,coat)
    }else if(index===2){
      rect(0,0,32,11,coat)
      rect(32,10,32,2,shadow)
      rect(42,10,4,1,accent)
      for(let x=0;x<8;x+=3)rect(20+x,23,2,5,coat)
      rect(20,22,8,2,shadow)
    }else if(index===3){
      rect(32,0,32,10,boots)
      rect(32,10,32,1,accent)
      rect(40,14,8,2,coat)
      rect(20,36,8,3,accent)
      rect(21,39,2,6,accent)
    }
    return g.canvas
  }
  function fabric(index:number) {
    const g=surface(64,32), colors=cloth[index]
    g.fillStyle=colors[1]
    g.fillRect(0,0,64,32)
    for(let y=0;y<20;y++)for(let x=0;x<10;x++){
      if(y<16){
        g.fillStyle=colors[1+Number(cape[y][x])]
        g.fillRect(1+x,1+y,1,1); g.fillRect(21-x,1+y,1,1)
      }
      const stripe=(y-Math.floor(x/2)+6)%6
      g.fillStyle=colors[1+(x===0||x===9||y===19?2:[3,2,2,1,0,0][stripe])]
      g.fillRect(24+x,2+y,1,1);g.fillRect(45-x,2+y,1,1)
    }
    return g.canvas
  }
  const fabrics=[null,...[1,2,3].map(fabric)]
  const textures=[skins.map((_,i)=>skin(i,false)),skins.map((_,i)=>skin(i,true))]
  const texture=(look:Look,part:Part)=> {
    const choice=look[part]
    if(typeof choice==='object')return choice.image
    return part==='skin'?textures[+look.thin][choice]:fabrics[choice]
  }
  function tile(canvas:HTMLCanvasElement,look:Look,part:Part){
    const g=canvas.getContext('2d')!
    g.imageSmoothingEnabled=false
    g.clearRect(0,0,canvas.width,canvas.height)
    const img=texture(look,part)
    if(!img) return
    if(part==='skin'){
      for(const x of [8,40])g.drawImage(img,x,8,8,8,0,0,canvas.width,canvas.height)
    }else if(part==='cape')g.drawImage(img,1,1,10,16,7,0,18,32)
    else for(let j=0;j<2;j++){
      g.save()
      if(j){g.translate(32,0);g.scale(-1,1)}
      g.translate(5,2);g.rotate(.18)
      g.drawImage(img,36,2,10,20,0,0,12,26)
      g.restore()
    }
  }
  function draw(canvas:HTMLCanvasElement,look:Look,degrees:number,part:Part,pitch=8){
    const g=canvas.getContext('2d')!
    g.resetTransform()
    g.clearRect(0,0,canvas.width,canvas.height)
    const scale=Math.min(canvas.width/36,canvas.height/40)
    g.translate(canvas.width/2,canvas.height/2)
    g.scale(scale,scale)
    g.imageSmoothingEnabled=false
    const angle=degrees*Math.PI/180, c=Math.cos(angle), s=Math.sin(angle)
    const tilt=Math.max(-35,Math.min(45,pitch))*Math.PI/180, cp=Math.cos(tilt), sp=Math.sin(tilt)
    const shadowAlpha=Math.max(0,Math.min(1,(tilt+0.12)/0.25))
    if(shadowAlpha>0){
      g.fillStyle=`rgba(12,11,32,${(0.6*shadowAlpha).toFixed(3)})`
      g.beginPath();g.ellipse(0,16*cp,9,Math.max(1.2,1.8+Math.max(0,sp-0.14)*7),0,0,Math.PI*2);g.fill()
    }
    const project=([x,y,z]:Point)=>{
      const x1=x*c-z*s, z1=z*c+x*s
      return [x1,y*cp+z1*sp,z1*cp-y*sp]
    }
    const faces:{depth:number,paint:()=>void}[]=[]
    function box(img:Texture,center:Point,w:number,h:number,d:number,u:number,v:number,extra=0,roll=0,mirror=false){
      const X=w/2+extra,Y=h/2+extra,Z=d/2+extra
      const point=(x:number,y:number,z:number)=>project([center[0]+x*Math.cos(roll)-y*Math.sin(roll),center[1]+y*Math.cos(roll)+x*Math.sin(roll),center[2]+z])
      function face(a:Point,b:Point,e:Point,tx:number,ty:number,tw:number,th:number,shade:number){
        const [ax,ay,az]=point(...a),[bx,by,bz]=point(...b),[ex,ey,ez]=point(...e)
        if((bx-ax)*(ey-ay)-(by-ay)*(ex-ax)<=0.001)return
        faces.push({depth:(bz+ez)/2,paint(){
          g.save()
          g.transform((bx-ax)/tw,(by-ay)/tw,(ex-ax)/th,(ey-ay)/th,ax,ay)
          if(mirror){g.translate(tw,0);g.scale(-1,1)}
          g.drawImage(img,u+tx,v+ty,tw,th,0,0,tw,th)
          if(shade&&!extra){g.fillStyle='rgba(12,10,32,'+shade+')';g.fillRect(0,0,tw,th)}
          g.restore()
        }})
      }
      face([-X,-Y,Z],[X,-Y,Z],[-X,Y,Z],d,d,w,h,0)
      face([X,-Y,-Z],[-X,-Y,-Z],[X,Y,-Z],2*d+w,d,w,h,.04)
      face([-X,-Y,-Z],[-X,-Y,Z],[-X,Y,-Z],0,d,d,h,.24)
      face([X,-Y,Z],[X,-Y,-Z],[X,Y,Z],w+d,d,d,h,.2)
      face([-X,-Y,-Z],[X,-Y,-Z],[-X,-Y,Z],d,0,w,d,0)
      face([-X,Y,Z],[X,Y,Z],[-X,Y,-Z],d+w,0,w,d,.3)
    }
    const body=texture(look,'skin')!, thin=look.thin?3:4
    function layer(position:Point,w:number,h:number,d:number,x:number,y:number,u:number,v:number){
      box(body,position,w,h,d,x,y)
      box(body,position,w,h,d,u,v,h===8?.35:.18)
    }
    layer([0,-12,0],8,8,8,0,0,32,0)
    layer([0,-2,0],8,12,4,16,16,16,32)
    layer([-4-thin/2,-2,0],thin,12,4,40,16,40,32)
    layer([4+thin/2,-2,0],thin,12,4,32,48,48,48)
    layer([-2,10,0],4,12,4,0,16,0,32)
    layer([2,10,0],4,12,4,16,48,0,48)
    const cape=texture(look,'cape'), wings=texture(look,'wings')
    if(part==='wings'&&wings){
      for(const side of [-1,1])box(wings,[side*6.4,2,-4],10,20,2,22,0,0,-side*.28,side===1)
    }else if(cape)box(cape,[0,0,-3.3],10,16,1,0,0)
    faces.sort((a,b)=>a.depth-b.depth).forEach(f=>f.paint())
  }
  return {draw,tile,texture,labels:(part:Part)=>(part==='skin'?skins:cloth).map(p=>p[0])}
})()
