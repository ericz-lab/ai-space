import { createHash } from "node:crypto";

/** The page a device sees before it is paired (docs/remote.md#pairing): it says so, takes the code in its address and waits for the click on the computer. */
export const PAIR_PATH = "/pair";

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f5f2;--ink:#1d1c1a;--dim:#6d6a64}
@media(prefers-color-scheme:dark){:root{--bg:#1b1a18;--ink:#eeece7;--dim:#a19d95}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif}
main{max-width:22rem;text-align:center}
h1{font-size:1.35rem;line-height:1.3;margin:0 0 .5rem;font-weight:600}
p{margin:0;color:var(--dim);text-wrap:pretty}
output{display:block;margin:1.5rem 0;font-size:3.25rem;line-height:1;font-weight:600;letter-spacing:.12em;text-indent:.12em;font-variant-numeric:tabular-nums}
output:empty{display:none}`;

const SCRIPT = `
const zh=/^zh/i.test(navigator.language);
document.documentElement.lang=zh?"zh-CN":"en";
const W=zh?{
none:["这台设备还没有连接","在运行 AI Space 的电脑上打开设置，选“连接设备”，扫描那里的二维码，或在这里打开复制来的链接。"],
busy:["正在连接…",""],
slow:["正在重新连接…","网络断了一下，正在重试，不用重新扫码。"],
ask:["在运行 AI Space 的电脑上点“允许”","确认那边显示的是同一个数字。"],
over:["这个二维码或链接已失效","在电脑上重新生成一个，再试一次。"],
no:["电脑上拒绝了这台设备","如果是误点，在电脑上重新生成二维码。"],
net:["连不上你的电脑","确认电脑开着并且已联网，然后刷新这个页面。"]}:{
none:["This device is not connected yet","On the computer that runs AI Space, open Settings, choose Connect a device, and scan the code there or open its link here."],
busy:["Connecting…",""],
slow:["Connecting again…","The network dropped for a moment. No need to scan again."],
ask:["Allow this device on the computer that runs AI Space","Check that it shows the same number."],
over:["This code is no longer valid","Make a new one on your computer and try again."],
no:["Your computer refused this device","If that was a mistake, make a new code there."],
net:["Can't reach your computer","Check that it is on and online, then reload this page."]};
const h=document.querySelector("h1"),p=document.querySelector("p"),n=document.querySelector("output");
const say=(k,number="")=>{h.textContent=W[k][0];p.textContent=W[k][1];n.textContent=number;document.title=W[k][0]};
const post=async(path,body,ms=8000)=>{const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(ms)});return r.ok?r.json():{state:"over"}};
const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));
(async()=>{
const code=location.hash.slice(1);
history.replaceState(null,"",location.pathname);
// A redirect keeps the fragment of the page it came from, such as "#/settings": that is no code.
if(!/^[\\w-]{16,}$/.test(code))return say("none");
say("busy");
// A phone's network may drop a connection without a word: each try has an end, and the next one is a new connection.
const claim=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(33)))).replace(/[+]/g,"-").replace(/[/]/g,"_");
let c;for(let i=0;!c;i++){try{c=await post("/pair/claim",{code,claim},i?8000:4000)}catch{if(i>=7)return say("net");say("slow");await sleep(500)}}
if(!c.number)return say("over");
say("ask",c.number);
let failed=0;
for(;;){
await sleep(1500);
let r;try{r=await post("/pair/wait",{claim});failed=0}catch{if(++failed>10)return say("net");continue}
if(r.state==="approved")return location.replace("/");
if(r.state==="refused")return say("no");
if(r.state!=="claimed")return say("over");
}})();`;

const sha = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>AI Space</title><style>${STYLE}</style><main aria-live="polite"><h1></h1><output></output><p></p></main><script>${SCRIPT}</script></html>`;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'none'; style-src ${sha(STYLE)}; script-src ${sha(SCRIPT)}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
};
export const pairPage = (): Response => new Response(HTML, { headers: HEADERS });
