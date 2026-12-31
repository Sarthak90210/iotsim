import {App} from '@modelcontextprotocol/ext-apps';
const app=new App({name:'ESP32 Bench viewer',version:'1.0.0'});
const picture=document.querySelector('img')!;
const button=document.querySelector('button')!;
app.ontoolresult=({content})=>{
  const image=content?.find(c=>c.type==='image');
  if(image?.type==='image' && image.mimeType==='image/jpeg') picture.src='data:image/jpeg;base64,'+image.data;
};
button.onclick=()=>{
  const zoom=picture.style.width!=='150%';
  picture.style.width=zoom?'150%':'100%';
  button.textContent=zoom?'Fit view':'Zoom in';
};
app.connect().catch(()=>{button.textContent='Viewer unavailable';button.disabled=true;});
