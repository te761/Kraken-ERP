import json, re, math, sys
sys.argv=['x']
src=open('/tmp/claude-0/k3/gen.py').read().split("V=[]")[0]
exec(src)
F,SH,SU='#9147e0','#6a2db8','#e9d8ff'
ARMS=[((175,262),[((120,270),(90,240),(60,262)),((35,280),(30,320),(55,330)),((75,338),(78,312),(64,308))]),
      ((185,272),[((150,300),(120,330),(105,350)),((92,368),(110,388),(124,372))]),
      ((205,276),[((205,310),(190,345),(175,360)),((162,374),(178,392),(190,378))]),
      ((222,272),[((250,300),(275,320),(298,348)),((310,364),(292,382),(282,366))]),
      ((235,262),[((280,268),(312,236),(340,256)),((366,274),(370,314),(345,322)),((326,328),(322,304),(336,302))])]
def kraken(hat=False, arms=ARMS):
    s=''.join(tentacle(st,sg,40,9,F,SU,side=-1) for st,sg in arms)
    s+=f'<ellipse cx="205" cy="262" rx="46" ry="20" fill="{F}"/>'
    s+=head(205,150,118,112,F,SH,tilt=-12)
    for x,y,r in [(150,90,14),(205,72,10),(258,98,16),(118,140,9),(282,150,11),(230,120,7)]: s+=f'<circle cx="{x}" cy="{y}" r="{r}" fill="{SH}"/>'
    s+=f'<ellipse cx="172" cy="214" rx="27" ry="30" fill="#fff" stroke="{OUT}" stroke-width="5"/><ellipse cx="236" cy="214" rx="27" ry="30" fill="#fff" stroke="{OUT}" stroke-width="5"/>'
    s+=f'<circle cx="180" cy="220" r="11" fill="{OUT}"/><circle cx="228" cy="220" r="11" fill="{OUT}"/><circle cx="184" cy="215" r="3.5" fill="#fff"/><circle cx="232" cy="215" r="3.5" fill="#fff"/>'
    s+=f'<path d="M142 186 C 156 178, 176 180, 196 192" fill="none" stroke="{OUT}" stroke-width="9" stroke-linecap="round"/><path d="M214 176 C 230 166, 252 166, 266 174" fill="none" stroke="{OUT}" stroke-width="9" stroke-linecap="round"/>'
    s+=f'<path d="M180 256 C 198 266, 222 262, 236 248" fill="none" stroke="{OUT}" stroke-width="6" stroke-linecap="round"/>'
    if hat:
        s+=f'<g transform="rotate(-12 205 150)"><path d="M100 70 C 104 0, 306 0, 310 70 Z" fill="#ffc83d" stroke="{OUT}" stroke-width="7" stroke-linejoin="round"/><path d="M205 6 V 70" stroke="{OUT}" stroke-width="6"/><path d="M160 14 C 150 32, 148 52, 148 70 M250 14 C 260 32, 262 52, 262 70" stroke="#e39a00" stroke-width="5" fill="none"/><rect x="80" y="62" width="250" height="22" rx="11" fill="#ffb300" stroke="{OUT}" stroke-width="7"/></g>'
    return s
T_MAIN='translate(6 62) scale(0.78)'
T_DRIVE='translate(52 6) scale(0.68)'
def arm(end_curl):
    return tentacle((196,262), end_curl, 30, 9, F, SU, side=1, n=50)
ARM_HOLD=arm([((240,270),(280,250),(300,232)),((314,220),(300,204),(290,214))])
ARM_UP=arm([((236,240),(280,170),(304,124)),((318,98),(300,84),(292,100))])
d=json.load(open('/tmp/claude-0/kraken2/compact.json'))
bodies={'main':f'<g transform="{T_MAIN}">{kraken()}</g>','hat':f'<g transform="{T_MAIN}">{kraken(hat=True)}</g>','drive':f'<g transform="{T_DRIVE}">{kraken()}</g>','logo':kraken()}
arms={'none':'','hold':ARM_HOLD,'up':ARM_UP}
scenes={}
for k,(b,props) in d['scenes'].items():
    if k=='kraken': scenes[k]=['logo','none','']; continue
    body={'hat':'hat','hold-hat':'hat','drive':'drive'}.get(b,'main')
    a={'hold':'hold','hold-hat':'hold','up':'up'}.get(b,'none')
    p=props
    if k=='truck':
        # Lenkrad-Arm der alten Figur entfernen, Lenkrad behalten
        p=re.sub(r'<path d="M108 116[^>]*/><path d="M108 116[^>]*/>','',p)
    scenes[k]=[body,a,f'<g transform="scale(2)">{p}</g>']
json.dump({'bodies':bodies,'arms':arms,'scenes':scenes},open('/tmp/claude-0/k3/a.json','w'))
# Vorschau
SQ='M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32s0 24.3-2.8 27.2C56.3 62 49.6 62 32 62s-24.3 0-27.2-2.8C2 56.3 2 49.6 2 32S2 7.7 4.8 4.8C7.7 2 14.4 2 32 2z'
COL={'users':('#62c3ff','#1f63e0'),'bank':('#62c3ff','#1f63e0'),'folder':('#ffbe55','#f06a1a'),'check':('#ffbe55','#f06a1a'),'columns':('#ffbe55','#f06a1a'),'calendar':('#ff8fb1','#e02a63'),'clipboard':('#6fe08a','#17994a'),'sun':('#6fe08a','#17994a'),'file-text':('#5ee0d0','#12877a'),'tape':('#5ee0d0','#12877a'),'receipt':('#5ee0d0','#12877a'),'id-card':('#ff9a7a','#e0452a'),'sitemap':('#ff9a7a','#e0452a'),'box':('#ffe066','#f0a400'),'tag':('#ffe066','#f0a400'),'ruler':('#ffe066','#f0a400'),'truck':('#9fd4ff','#3d7fc4'),'building':('#79858c','#2b3236'),'user':('#79858c','#2b3236'),'shield':('#79858c','#2b3236'),'hash':('#79858c','#2b3236'),'funnel':('#c79bff','#7a3fe0'),'kraken':('#ffffff','#e6d9fb')}
html='<html><body style="margin:0;background:#eee;display:flex;flex-wrap:wrap;gap:16px;padding:16px;font:12px Arial">'
for k,(b,a,p) in scenes.items():
    c1,c2=COL[k]; inner=bodies[b]+arms[a]+p
    t=lambda sz: f'<svg viewBox="0 0 64 64" width="{sz}" height="{sz}"><defs><linearGradient id="g{k}{sz}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{c1}"/><stop offset="1" stop-color="{c2}"/></linearGradient></defs><path d="{SQ}" fill="url(#g{k}{sz})"/><svg x="3" y="3" width="58" height="58" viewBox="0 0 400 400">{inner}</svg></svg>'
    html+=f'<div style="text-align:center">{t(128)}<br>{t(40)} {t(22)}<br>{k}</div>'
open('/tmp/claude-0/k3/a.html','w').write(html+'</body></html>')
