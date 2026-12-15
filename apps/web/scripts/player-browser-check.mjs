import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const fullHd = process.argv.includes('--full-hd');
// LOCAL_TEST: real HLS client, media and Brave. All provider/chain requests are intercepted locally.
const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = await mkdtemp(join(tmpdir(), 'youtick-player-check-'));
function ffmpeg(args) {
 const result=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-y',...args],{encoding:'utf8'});
 if(result.status!==0) throw Error(result.stderr || 'ffmpeg failed');
}
ffmpeg(['-f','lavfi','-i',fullHd?'testsrc2=size=1920x1080:rate=30':'testsrc2=size=1280x720:rate=24','-t','30','-an','-c:v','libx264','-preset','ultrafast','-crf','30','-pix_fmt','yuv420p',join(output,'source.mp4')]);
ffmpeg(['-i',join(output,'source.mp4'),'-c','copy','-f','hls','-hls_segment_type','fmp4','-hls_time','4','-hls_playlist_type','vod','-hls_segment_filename',join(output,'part%d.mp4'),join(output,'video.m3u8')]);
const entry=`import React from 'react';
import {createRoot} from 'react-dom/client';
import {TicketPlayer} from './components/v2/TicketPlayer';
 window.ticketReads=0;
 createRoot(document.getElementById('root')).render(<div style={{padding:32}}><TicketPlayer bridgeUrl="https://bridge.example" network="testnet" contractId="market.testnet" device={{}} ticketId={'a'.repeat(64)} firstPlay/></div>);
`;
const bundle=await build({stdin:{contents:entry,loader:'tsx',resolveDir:web},bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',alias:{util:createRequire(import.meta.url).resolve('next/dist/compiled/util')},define:{'process.env.NODE_ENV':'"development"','process.env':'{}',global:'globalThis',__dirname:'"/"'},plugins:[{name:'local-only',setup(b){
 b.onLoad({filter:/lib\/constants\.ts$/},()=>({loader:'js',contents:`export const V2_MEDIA_CONFIG={profile:'stream',streamCustomerCode:'fixture1'};export const APP_CONFIG={publicAppUrl:'http://localhost'};export const NEAR_CONFIG={marketContractId:'market.testnet'};export const NEAR_NETWORK='testnet';export const FEATURE_FLAGS={};export const GAS_CONSTANTS={sessionKeyAllowance:"0.1"};`}));
 b.onLoad({filter:/lib\/v2\/playback\.ts$/},()=>({loader:'js',contents:`export const isTransientPlaybackError=()=>false;export async function requestPlaybackV3Token(){
   window.ticketReads++;return {provider:'cloudflare-stream',playbackId:'fixture1',token:'eyJabc.bbb.ccc',hlsUrl:'https://customer-fixture1.cloudflarestream.com/eyJabc.bbb.ccc/manifest/video.m3u8',expiresAtMs:Date.now()+300000};
 }`}));
}}]});
const compiler=await compile('@import "tailwindcss"; @theme { --color-near-green: #00ec97; }',{base:web,onDependency(){}});
const css=compiler.build(new Scanner({sources:[{base:web,pattern:'components/**/*.tsx',negated:false}]}).scan());
const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/bundle.js'?'text/javascript':req.url==='/style.css'?'text/css':'text/html');res.end(req.url==='/bundle.js'?bundle.outputFiles[0].text:req.url==='/style.css'?css:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body style="margin:0;background:#09090b;color:white;font-family:system-ui"><main style="max-width:960px;margin:48px auto"><div id="root"></div></main><script src="/bundle.js"></script>');});
await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;let page;
try {
 browser=await chromium.launch({executablePath:'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',headless:true});
 const context=await browser.newContext({viewport:{width:1000,height:760},locale:'en-US',hasTouch:true});page=await context.newPage();
 const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error('Browser exception:',e.stack)});let mediaRequests=0;
 await context.route('**/*',async route=>{const req=route.request(),url=new URL(req.url());if(url.hostname==='localhost')return route.continue();
  if(url.hostname==='customer-fixture1.cloudflarestream.com'){
   assert.equal(req.headers()['livepeer-jwt'],undefined);
   mediaRequests++;
   const file=url.pathname.split('/').at(-1);
   assert.match(file,/^(video\.m3u8|init\.mp4|part\d+\.mp4)$/);
   const playlist=file==='video.m3u8';
   let body=await readFile(join(output,file));
   if(playlist)body=body.toString().replace(/(init|part\d+)\.mp4/g,'../../0123456789abcdef0123456789abcdef/video/720/$1.mp4?p=test&s=test');
   return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':'*','Content-Type':playlist?'application/vnd.apple.mpegurl':'video/mp4'},body});
  }
  return route.abort();
 });
 console.log(JSON.stringify({output}));
 const url=`http://localhost:${server.address().port}`;
  await page.setViewportSize({width:320,height:650});
  await page.goto(url+'?ticket');
  const play=page.getByRole('button',{name:'Play',exact:true});
  await play.waitFor();
  assert.equal(await page.evaluate(()=>window.ticketReads),0);
  await play.click();
  await page.waitForFunction(()=>document.querySelector('video').currentTime>0);
  await page.locator('video').evaluate(v=>v.pause());
  await page.getByRole('button',{name:'Forward 10 seconds'}).click();
  await page.waitForFunction(()=>document.querySelector('video').currentTime>=10);
  await page.getByRole('button',{name:'Back 10 seconds'}).click();
  assert.ok(await page.locator('video').evaluate(v=>v.currentTime<2&&v.paused));
  await page.getByLabel('Speed',{exact:true}).selectOption('1.5');
  assert.equal(await page.locator('video').evaluate(v=>v.playbackRate),1.5);
  const mark=page.getByText(/^youtick · /);
  const bounds=await mark.boundingBox(), video=await page.locator('video').boundingBox();
  assert.ok(bounds.x>=video.x&&bounds.x+bounds.width<=video.x+video.width&&bounds.height<24);
  await page.getByRole('button',{name:'Full screen'}).click();
  await page.waitForFunction(()=>document.fullscreenElement?.contains(document.querySelector('video')));
  assert.ok(await mark.evaluate(el=>document.fullscreenElement.contains(el)));
  await page.getByRole('button',{name:'Exit full screen'}).click();
  await page.waitForFunction(()=>!document.fullscreenElement);
  assert.equal(await page.evaluate(()=>window.ticketReads),1);
  await page.getByRole('button',{name:'Forward 10 seconds'}).click();
  await page.waitForFunction(()=>document.querySelector('video').currentTime>=10);
  await page.locator('video').evaluate(v=>v.dispatchEvent(new Event('error')));
  await page.getByRole('alert').waitFor();
  assert.ok(await page.locator('video').evaluate(v=>v.paused&&!v.getAttribute('src')));
  await page.getByRole('button',{name:/Continue from/}).click();
  await page.waitForFunction(()=>document.querySelector('video').currentTime>=10&&!document.querySelector('video').paused);
  assert.equal(await page.locator('video').evaluate(v=>v.playbackRate),1.5);
  assert.equal(await page.evaluate(()=>window.ticketReads),2);
  const limited=await context.newPage();
  await limited.addInitScript(()=>{
   window.MediaSource=window.ManagedMediaSource=window.WebKitMediaSource=undefined;
   HTMLMediaElement.prototype.canPlayType=()=>'';
  });
  await limited.goto(url+'?ticket');
  await limited.getByRole('button',{name:'Play',exact:true}).click();
  await limited.getByRole('alert').waitFor();
  assert.equal(await limited.evaluate(()=>window.ticketReads),0);
  await limited.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({result:'PASS', evidence:'LOCAL_TEST', mediaRequests, realProvider:false}));
}catch(error){if(page&&!page.isClosed()&&browser?.isConnected()){console.log(await page.evaluate(()=>({text:document.body.innerText,video:[...document.querySelectorAll('video')].map(v=>({time:v.currentTime,ready:v.readyState,paused:v.paused,error:v.error?.code}))})));await page.screenshot({path:join(output,'failure.png')})}throw error}finally{await browser?.close();await new Promise(r=>server.close(r))}
