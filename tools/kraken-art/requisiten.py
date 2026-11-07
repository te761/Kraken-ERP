# Erzeugt die Kraken-Szenen (200x200) als SVG-Strings
O='#2e1752'; B='#9d5ce6'; BD='#7a3cc8'; S='#d4b3ff'; SU='#efe2ff'; PUP='#1b0e33'
def tube(d, w=20):
    return f'<path d="{d}" fill="none" stroke="{O}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/><path d="{d}" fill="none" stroke="{B}" stroke-width="{w-7}" stroke-linecap="round" stroke-linejoin="round"/>'
LEGS=['M70 118 C 46 126, 26 120, 22 104 C 19 92, 33 88, 36 98',
      'M78 128 C 62 150, 40 162, 26 156 C 16 151, 22 140, 30 146',
      'M88 134 C 84 158, 76 176, 60 182 C 50 185, 50 172, 58 174',
      'M100 134 C 104 160, 114 176, 130 180 C 140 182, 140 170, 132 172',
      'M110 128 C 128 148, 150 156, 164 150 C 174 145, 168 134, 160 140']
SUCK=[(46,124),(30,112),(56,152),(38,158),(80,164),(70,178),(108,164),(120,177),(136,150),(152,153)]
ARM_DEFAULT='M116 116 C 140 110, 156 94, 158 76 C 159 66, 148 66, 150 74'
def body(arm=ARM_DEFAULT, legs=True, hat=False, mood='grin'):
    s=''
    if legs:
        s+=''.join(tube(d) for d in LEGS)
        s+=''.join(f'<circle cx="{x}" cy="{y}" r="2.6" fill="{SU}"/>' for x,y in SUCK)
    if arm: s+=tube(arm)
    s+=f'<path d="M42 84 C 40 44, 64 20, 94 20 C 128 20, 150 46, 146 84 C 144 112, 124 132, 94 132 C 64 132, 44 112, 42 84 Z" fill="{B}" stroke="{O}" stroke-width="5"/>'
    s+=f'<path d="M47 98 C 62 122, 126 122, 141 98 C 137 120, 118 132, 94 132 C 70 132, 51 120, 47 98 Z" fill="{BD}" opacity=".55"/>'
    for cx,cy,rx,ry in [(70,40,8,6),(98,31,10,6),(124,44,8,7),(58,62,5,4),(86,52,5,4),(134,66,5,4),(112,55,4,3)]:
        s+=f'<ellipse cx="{cx}" cy="{cy}" rx="{rx}" ry="{ry}" fill="{S}"/>'
    s+='<path d="M56 54 C 59 44, 64 38, 72 33" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="5" stroke-linecap="round"/>'
    s+=f'<ellipse cx="78" cy="88" rx="14" ry="15" fill="#fff" stroke="{O}" stroke-width="4"/><ellipse cx="110" cy="88" rx="14" ry="15" fill="#fff" stroke="{O}" stroke-width="4"/>'
    s+=f'<circle cx="82" cy="91" r="6.5" fill="{PUP}"/><circle cx="106" cy="91" r="6.5" fill="{PUP}"/><circle cx="84" cy="88.5" r="2" fill="#fff"/><circle cx="108" cy="88.5" r="2" fill="#fff"/>'
    s+=f'<path d="M62 72 C 70 70, 80 73, 90 79 M126 72 C 118 70, 108 73, 98 79" fill="none" stroke="{O}" stroke-width="6" stroke-linecap="round"/>'
    if mood=='grin': s+=f'<path d="M82 110 Q 95 121 110 107" fill="none" stroke="{O}" stroke-width="5" stroke-linecap="round"/>'
    if hat:
        s+=f'<path d="M50 44 C 52 12, 136 12, 138 44 Z" fill="#ffc83d" stroke="{O}" stroke-width="5" stroke-linejoin="round"/><path d="M94 14 V 44" stroke="{O}" stroke-width="4"/><rect x="40" y="40" width="108" height="11" rx="5.5" fill="#ffb300" stroke="{O}" stroke-width="5"/>'
    return s
def R(x,y,w,h,fill,rx=6,sw=5): return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{O}" stroke-width="{sw}"/>'
def L(d,c=O,w=5): return f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>'
def C(x,y,r,fill,sw=5): return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{fill}" stroke="{O}" stroke-width="{sw}"/>'
def P(d,fill,sw=5): return f'<path d="{d}" fill="{fill}" stroke="{O}" stroke-width="{sw}" stroke-linejoin="round"/>'
ARM_HOLD='M118 112 C 138 118, 150 124, 160 118 C 168 113, 164 104, 156 108'   # Arm nach rechts vorne
ARM_UP='M120 106 C 146 96, 164 78, 168 56 C 170 46, 158 46, 160 54'
S_={}
S_['kraken']=body()
S_['users']=body(ARM_UP)+R(150,26,34,56,'#2b2f3a',7)+R(155,33,24,38,'#7fd3ff',3,3)+C(167,77,2.5,'#fff',2)+L('M186 30 c 6 4 6 12 0 16 M192 24 c 10 8 10 22 0 30',O,4)
S_['bank']=body(ARM_HOLD)+''.join(P(f'M140 {y} a 24 8 0 0 0 48 0 v -10 a 24 8 0 0 0 -48 0 Z','#ffcf4d') for y in (178,164,150,136))+P('M140 126 a 24 8 0 0 0 48 0 a 24 8 0 0 0 -48 0 Z','#ffe08a')+'<text x="164" y="131" font-size="11" font-weight="700" text-anchor="middle" fill="#2e1752" font-family="Arial">€</text>'
S_['folder']=body(ARM_HOLD)+P('M118 80 h 28 l 10 10 h 40 v 76 h -78 Z','#ffb347')+P('M118 98 h 78 v 68 h -78 Z','#ffd27a')+L('M132 118 h 40','#e69a2e',5)
S_['check']=body(ARM_HOLD)+R(132,70,56,96,'#fff7e8',6)+R(148,62,24,14,'#c9b7a3',4,4)+L('M144 108 l 10 10 l 22 -24','#2fbf71',8)+L('M144 140 h 30 M144 152 h 22','#c9b7a3',4)
S_['columns']=body(ARM_UP)+R(128,62,66,74,'#ffffff',6)+R(134,70,14,20,'#ffb347',2,3)+R(152,70,14,30,'#7fd3ff',2,3)+R(170,70,16,14,'#7be38f',2,3)+L('M140 136 l -8 40 M182 136 l 8 40',O,5)
S_['calendar']=body(ARM_HOLD)+R(128,74,64,72,'#ffffff',8)+P('M128 82 a 8 8 0 0 1 8 -8 h 48 a 8 8 0 0 1 8 8 v 12 h -64 Z','#ff5c7a')+L('M144 66 v 16 M176 66 v 16',O,6)+''.join(R(x,y,10,9,'#ffd6df',2,2) for x in (138,154,170) for y in (104,120))+L('M150 132 l 8 8 l 16 -18','#2fbf71',6)
S_['clipboard']=body(ARM_HOLD,hat=True)+R(134,78,52,80,'#fff7e8',6)+R(148,70,24,14,'#c9b7a3',4,4)+L('M144 104 h 32 M144 118 h 32 M144 132 h 20','#9c8a76',4)+L('M150 146 c 6 -10 10 6 16 -4 s 8 4 12 -2','#2e1752',3)
S_['sun']=body(ARM_HOLD)+C(172,38,20,'#ffd23f',5)+R(130,96,46,56,'#ffffff',8)+R(130,112,46,10,'#9d5ce6',0,0)+L('M176 106 c 18 0 18 30 0 30',O,6)+L('M142 86 c -5 -9 5 -11 0 -20 M160 86 c -5 -9 5 -11 0 -20','#f4ecff',5)
S_['file-text']=body(ARM_UP)+P('M128 70 h 42 l 18 18 v 82 h -60 Z','#ffffff')+P('M170 70 v 18 h 18','#e6e1f0')+L('M138 104 h 38 M138 118 h 38 M138 132 h 26','#b9b2c7',4)+L('M140 156 c 8 -10 12 4 20 -4','#2e1752',3)+P('M166 64 l 6 -6 l 10 10 l -40 40 l -12 4 l 4 -12 Z','#ff8a3d')
S_['tape']=body(ARM_HOLD)+R(20,166,150,16,'#ffd23f',2,4)+''.join(L(f'M{x} 166 v 7',O,3) for x in range(32,166,14))+C(162,138,24,'#ff5c5c')+C(162,138,8,'#ffffff',4)
S_['receipt']=body(ARM_HOLD)+P('M134 62 h 52 v 110 l -9 -7 l -9 7 l -8 -7 l -9 7 l -8 -7 l -9 7 Z','#ffffff')+L('M144 82 h 32 M144 96 h 32 M144 110 h 20',  '#b9b2c7',4)+'<text x="160" y="152" font-size="30" font-weight="700" text-anchor="middle" fill="#2fbf71" font-family="Arial">€</text>'
S_['id-card']=body(ARM_HOLD)+L('M150 70 l 10 30 l 10 -30','#ff5c7a',5)+R(130,98,62,44,'#ffffff',6)+C(147,116,7,'#ffcf9e',3)+L('M136 136 c 2 -8 20 -8 22 0',O,3)+L('M164 112 h 20 M164 124 h 14','#b9b2c7',4)
S_['sitemap']=body(ARM_UP)+R(146,46,30,22,'#7fd3ff',4)+R(126,108,30,22,'#ffb347',4)+R(166,108,30,22,'#7be38f',4)+L('M161 68 v 18 M141 108 v -22 h 40 v 22',O,5)
S_['box']=body(ARM_HOLD)+P('M126 108 l 34 -14 l 34 14 v 50 l -34 14 l -34 -14 Z','#d9a066')+P('M126 108 l 34 14 l 34 -14','#e8b880')+L('M160 122 v 50',O,5)+L('M143 101 l 34 14','#f5e6c8',5)
S_['tag']=body(ARM_HOLD)+P('M134 86 h 40 l 22 26 l -22 26 h -40 Z','#ffd23f')+C(178,112,5,'#ffffff',3)+L('M144 104 h 18 M144 120 h 12',O,4)
S_['funnel']=body(ARM_HOLD)+P('M128 76 h 64 l -24 36 v 30 l -16 10 v -40 Z','#ffd23f')+L('M136 88 h 48',O,4)+C(142,62,7,'#62c3ff',3)+C(160,56,7,'#ff8fb1',3)+C(178,62,7,'#6fe08a',3)+C(160,166,8,'#2fbf71',3)+L('M156 166 l 3 3 l 5 -6','#ffffff',2.5)
S_['ruler']=body(ARM_HOLD)+R(24,160,166,24,'#ffd23f',4)+''.join(L(f'M{x} 160 v {10 if i%2 else 6}',O,3) for i,x in enumerate(range(36,184,12)))
S_['truck']=body(None,legs=False)+P('M14 132 c 0 -12 8 -18 20 -18 h 52 l 22 -22 h 52 c 18 0 30 14 34 34 l 2 10 v 22 h -180 Z','#ff6b4a')+P('M112 98 h 44 c 10 0 18 8 22 20 h -78 Z','#bfe7ff')+R(14,140,182,12,'#ffd23f',2,4)+C(54,166,18,'#3b3f4a')+C(54,166,7,'#c9ccd3',3)+C(158,166,18,'#3b3f4a')+C(158,166,7,'#c9ccd3',3)+C(120,104,13,'none',5)+tube('M108 116 C 112 112, 118 106, 120 98',16)+C(186,140,5,'#fff3a6',3)
S_['building']=body(ARM_HOLD)+R(132,40,58,136,'#c7d4e6',4)+''.join(R(x,y,12,14,'#7fd3ff',2,3) for x in (142,166) for y in (54,80,106))+R(152,146,18,30,'#8a6b4a',2,4)
S_['user']=body(ARM_HOLD)+C(154,104,14,'#ffd23f')+C(154,104,5,'#ffffff',3)+P('M166 100 h 28 v 8 h -6 v 8 h -6 v -8 h -16 Z','#ffd23f')
S_['shield']=body(ARM_HOLD)+P('M162 64 l 30 12 v 30 c 0 24 -14 40 -30 48 c -16 -8 -30 -24 -30 -48 v -30 Z','#5aa9ff')+L('M148 108 l 10 10 l 20 -22','#ffffff',8)
S_['hash']=body(ARM_UP)+R(128,84,66,58,'#2b2f3a',8)+'<text x="161" y="124" font-size="30" font-weight="700" text-anchor="middle" fill="#7be38f" font-family="Arial">123</text>'
import json
json.dump(S_, open('/tmp/claude-0/kraken2/scenes.json','w'))
COLORS={'users':('#62c3ff','#1f63e0'),'bank':('#62c3ff','#1f63e0'),'folder':('#ffbe55','#f06a1a'),'check':('#ffbe55','#f06a1a'),'columns':('#ffbe55','#f06a1a'),'calendar':('#ff8fb1','#e02a63'),'clipboard':('#6fe08a','#17994a'),'sun':('#6fe08a','#17994a'),'file-text':('#5ee0d0','#12877a'),'tape':('#5ee0d0','#12877a'),'receipt':('#5ee0d0','#12877a'),'id-card':('#ff9a7a','#e0452a'),'sitemap':('#ff9a7a','#e0452a'),'box':('#ffe066','#f0a400'),'tag':('#ffe066','#f0a400'),'ruler':('#ffe066','#f0a400'),'truck':('#9fd4ff','#3d7fc4'),'building':('#79858c','#2b3236'),'user':('#79858c','#2b3236'),'shield':('#79858c','#2b3236'),'hash':('#79858c','#2b3236'),'funnel':('#c79bff','#7a3fe0'),'kraken':('#ffffff','#e6d9fb')}
SQ='M32 2c17.6 0 24.3 0 27.2 2.8C62 7.7 62 14.4 62 32s0 24.3-2.8 27.2C56.3 62 49.6 62 32 62s-24.3 0-27.2-2.8C2 56.3 2 49.6 2 32S2 7.7 4.8 4.8C7.7 2 14.4 2 32 2z'
html='<html><body style="background:#eee;display:flex;flex-wrap:wrap;gap:18px;padding:20px;font:12px sans-serif">'
for k,v in S_.items():
    a,b=COLORS[k]
    tile=f'<svg viewBox="0 0 64 64" width="SIZE" height="SIZE"><defs><linearGradient id="g{k}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{a}"/><stop offset="1" stop-color="{b}"/></linearGradient></defs><path d="{SQ}" fill="url(#g{k})"/><svg x="4" y="4" width="56" height="56" viewBox="0 0 200 200">{v}</svg></svg>'
    html+=f'<div style="text-align:center">{tile.replace("SIZE","128")}<br>{tile.replace("SIZE","44")} {tile.replace("SIZE","22")}<br>{k}</div>'
open('/tmp/claude-0/kraken2/sheet.html','w').write(html+'</body></html>')

# Kompakte Ausgabe: Körper-Varianten einmal, je Szene nur Variante + Requisiten
BODIES={'default':body(),'hold':body(ARM_HOLD),'up':body(ARM_UP),'hold-hat':body(ARM_HOLD,hat=True),'drive':body(None,legs=False)}
compact={}
for k,v in S_.items():
    for bk,bv in sorted(BODIES.items(), key=lambda x:-len(x[1])):
        if v.startswith(bv): compact[k]=[bk, v[len(bv):]]; break
    else: raise SystemExit('kein Körper für '+k)
json.dump({'bodies':BODIES,'scenes':compact}, open('/tmp/claude-0/kraken2/compact.json','w'))
