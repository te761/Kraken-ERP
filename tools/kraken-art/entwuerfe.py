import math
OUT='#22103d'
def bez(p0,p1,p2,p3,t):
    u=1-t; return tuple(u**3*a+3*u*u*t*b+3*u*t*t*c+t**3*d for a,b,c,d in zip(p0,p1,p2,p3))
def tentacle(start, segs, w0, w1, fill, sucker=None, side=1, n=70):
    pts=[]; cur=start
    for (c1,c2,e) in segs:
        for i in range(n//len(segs)):
            pts.append(bez(cur,c1,c2,e,i/(n//len(segs))))
        cur=e
    pts.append(cur)
    L=[];Rr=[];N=len(pts)
    for i,p in enumerate(pts):
        a=pts[max(i-1,0)]; b=pts[min(i+1,N-1)]
        dx,dy=b[0]-a[0],b[1]-a[1]; l=math.hypot(dx,dy) or 1
        nx,ny=-dy/l,dx/l
        w=(w0+(w1-w0)*(i/(N-1)))/2
        L.append((p[0]+nx*w,p[1]+ny*w)); Rr.append((p[0]-nx*w,p[1]-ny*w))
    d='M'+' L'.join(f'{x:.1f} {y:.1f}' for x,y in L+Rr[::-1])+' Z'
    s=f'<path d="{d}" fill="{fill}" stroke="{OUT}" stroke-width="5" stroke-linejoin="round"/>'
    s+=f'<circle cx="{pts[-1][0]:.1f}" cy="{pts[-1][1]:.1f}" r="{w1/2:.1f}" fill="{fill}"/>'
    if sucker:
        for i in range(8,N-6,6):
            p=pts[i]; a=pts[i-1]; b=pts[i+1]
            dx,dy=b[0]-a[0],b[1]-a[1]; l=math.hypot(dx,dy) or 1
            nx,ny=-dy/l*side,dx/l*side
            w=(w0+(w1-w0)*(i/(N-1)))/2
            r=max(2.2,w*0.32)
            s+=f'<ellipse cx="{p[0]+nx*w*0.72:.1f}" cy="{p[1]+ny*w*0.72:.1f}" rx="{r:.1f}" ry="{r*0.8:.1f}" fill="{sucker}" stroke="{OUT}" stroke-width="2"/>'
    return s
def head(cx,cy,rx,ry,fill,shade,tilt=0):
    s=f'<g transform="rotate({tilt} {cx} {cy})"><ellipse cx="{cx}" cy="{cy}" rx="{rx}" ry="{ry}" fill="{fill}" stroke="{OUT}" stroke-width="6"/>'
    s+=f'<path d="M{cx-rx*0.95} {cy+ry*0.2} C {cx-rx*0.6} {cy+ry*1.05}, {cx+rx*0.6} {cy+ry*1.05}, {cx+rx*0.95} {cy+ry*0.2} C {cx+rx*0.8} {cy+ry*0.9}, {cx-rx*0.8} {cy+ry*0.9}, {cx-rx*0.95} {cy+ry*0.2} Z" fill="{shade}" opacity=".6"/>'
    s+=f'<path d="M{cx-rx*0.62} {cy-ry*0.45} C {cx-rx*0.5} {cy-ry*0.75}, {cx-rx*0.25} {cy-ry*0.9}, {cx} {cy-ry*0.93}" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="9" stroke-linecap="round"/></g>'
    return s
def face_body(path,fill,shade):
    return f'<path d="{path}" fill="{fill}" stroke="{OUT}" stroke-width="6" stroke-linejoin="round"/>'
SVG=lambda inner,label: f'<div style="text-align:center;font:600 22px Arial;color:#22103d"><svg viewBox="0 0 400 400" width="380" height="380" style="background:#fff;border-radius:28px;box-shadow:0 6px 20px rgba(0,0,0,.12)">{inner}</svg><div style="margin-top:10px">{label}</div></div>'

V=[]
# A – Bauleiter: selbstbewusst, eine Braue hoch, Grinsen, breite Wellenarme, dunkle runde Flecken
F,SH,SU='#9147e0','#6a2db8','#e9d8ff'
s=''
arms=[((175,262),[((120,270),(90,240),(60,262)),((35,280),(30,320),(55,330)),((75,338),(78,312),(64,308))]),
      ((185,272),[((150,300),(120,330),(105,350)),((92,368),(110,388),(124,372))]),
      ((205,276),[((205,310),(190,345),(175,360)),((162,374),(178,392),(190,378))]),
      ((222,272),[((250,300),(275,320),(298,348)),((310,364),(292,382),(282,366))]),
      ((235,262),[((280,268),(312,236),(340,256)),((366,274),(370,314),(345,322)),((326,328),(322,304),(336,302))])]
for st,sg in arms: s+=tentacle(st,sg,40,9,F,SU,side=-1)
s+=f'<ellipse cx="205" cy="262" rx="46" ry="20" fill="{F}"/>'
s+=head(205,150,118,112,F,SH,tilt=-12)
for x,y,r in [(150,90,14),(205,72,10),(258,98,16),(118,140,9),(282,150,11),(230,120,7)]: s+=f'<circle cx="{x}" cy="{y}" r="{r}" fill="{SH}"/>'
s+=f'<ellipse cx="172" cy="214" rx="27" ry="30" fill="#fff" stroke="{OUT}" stroke-width="5"/><ellipse cx="236" cy="214" rx="27" ry="30" fill="#fff" stroke="{OUT}" stroke-width="5"/>'
s+=f'<circle cx="180" cy="220" r="11" fill="{OUT}"/><circle cx="228" cy="220" r="11" fill="{OUT}"/><circle cx="184" cy="215" r="3.5" fill="#fff"/><circle cx="232" cy="215" r="3.5" fill="#fff"/>'
s+=f'<path d="M142 186 C 156 178, 176 180, 196 192" fill="none" stroke="{OUT}" stroke-width="9" stroke-linecap="round"/><path d="M214 176 C 230 166, 252 166, 266 174" fill="none" stroke="{OUT}" stroke-width="9" stroke-linecap="round"/>'
s+=f'<path d="M180 256 C 198 266, 222 262, 236 248" fill="none" stroke="{OUT}" stroke-width="6" stroke-linecap="round"/>'
V.append(SVG(s,'A – „Bauleiter“: selbstbewusst, Grinsen'))

# B – Wild: grimmige Augen, Arme hochgerissen, helle Ringe am Kopf, dunkleres Lila
F,SH,SU='#7a35d0','#55219c','#d8c2ff'
s=''
arms=[((170,262),[((120,250),(70,210),(60,160)),((52,120),(85,100),(96,128)),((104,148),(84,156),(80,142))]),
      ((178,272),[((130,300),(80,300),(50,330)),((28,352),(52,380),(68,360))]),
      ((198,280),[((190,320),(150,350),(140,380)),((134,396),(160,398),(160,380))]),
      ((218,280),[((230,320),(270,340),(282,375)),((290,396),(262,398),(262,380))]),
      ((232,272),[((280,300),(330,300),(352,332)),((372,356),(346,380),(332,360))]),
      ((240,262),[((290,250),(332,210),(340,160)),((346,118),(312,100),(304,128)),((298,148),(318,156),(322,142))])]
for st,sg in arms: s+=tentacle(st,sg,38,8,F,SU,side=1)
s+=f'<ellipse cx="205" cy="268" rx="46" ry="20" fill="{F}"/>'
s+=head(205,148,112,116,F,SH,tilt=8)
for y in (70,100,130): s+=f'<path d="M{118+ (y-70)*0.2} {y+8} C 170 {y-6}, 240 {y-6}, {292-(y-70)*0.2} {y+8}" fill="none" stroke="#b58cff" stroke-width="8" stroke-linecap="round" transform="rotate(8 205 148)"/>'
s+=f'<path d="M146 210 C 150 194, 186 192, 196 214 C 186 236, 152 234, 146 210 Z" fill="#fff36b" stroke="{OUT}" stroke-width="5"/><path d="M262 210 C 258 194, 222 192, 212 214 C 222 236, 256 234, 262 210 Z" fill="#fff36b" stroke="{OUT}" stroke-width="5"/>'
s+=f'<rect x="168" y="204" width="8" height="20" rx="4" fill="{OUT}"/><rect x="232" y="204" width="8" height="20" rx="4" fill="{OUT}"/>'
s+=f'<path d="M140 190 L 198 206 M268 190 L 210 206" stroke="{OUT}" stroke-width="10" stroke-linecap="round"/>'
s+=f'<path d="M184 250 Q 204 238 226 250" fill="none" stroke="{OUT}" stroke-width="6" stroke-linecap="round"/>'
V.append(SVG(s,'B – „Wild“: grimmig, Arme in der Luft'))

# C – Frech-freundlich: runde große Augen, breites Lachen mit Zähnen, helle Punkte, eingerollte Arme
F,SH,SU='#a865f2','#7c3bd0','#f3e8ff'
s=''
arms=[((172,266),[((130,280),(100,300),(110,330)),((118,356),(150,350),(140,330))]),
      ((186,276),[((170,310),(150,350),(170,370)),((186,384),(204,362),(188,352))]),
      ((214,276),[((230,310),(250,350),(230,370)),((214,384),(196,362),(212,352))]),
      ((228,266),[((270,280),(300,300),(290,330)),((282,356),(250,350),(260,330))]),
      ((160,250),[((110,250),(60,262),(48,232)),((38,206),(68,192),(76,212))]),
      ((240,250),[((290,250),(340,262),(352,232)),((362,206),(332,192),(324,212))])]
for st,sg in arms: s+=tentacle(st,sg,36,10,F,SU,side=-1)
s+=f'<ellipse cx="200" cy="262" rx="48" ry="20" fill="{F}"/>'
s+=head(200,150,112,112,F,SH)
for x,y,r in [(140,96,8),(178,74,6),(232,80,9),(268,112,7),(120,150,5),(286,158,6),(205,104,5)]: s+=f'<circle cx="{x}" cy="{y}" r="{r}" fill="#d9bbff"/>'
s+=f'<circle cx="166" cy="200" r="30" fill="#fff" stroke="{OUT}" stroke-width="5"/><circle cx="234" cy="200" r="30" fill="#fff" stroke="{OUT}" stroke-width="5"/>'
s+=f'<circle cx="172" cy="206" r="14" fill="{OUT}"/><circle cx="228" cy="206" r="14" fill="{OUT}"/><circle cx="177" cy="200" r="5" fill="#fff"/><circle cx="233" cy="200" r="5" fill="#fff"/>'
s+=f'<path d="M150 166 L 186 176 M250 166 L 214 176" stroke="{OUT}" stroke-width="8" stroke-linecap="round"/>'
s+=f'<path d="M168 238 C 180 268, 222 268, 234 238 Z" fill="#fff" stroke="{OUT}" stroke-width="5" stroke-linejoin="round"/><path d="M168 238 H 234" stroke="{OUT}" stroke-width="3"/>'
V.append(SVG(s,'C – „Frech“: großes Lachen, verschmitzt'))

# D – Emblem: Kopf mit acht Armen im Kreis, zum Logo
F,SH,SU='#8a3fdc','#5f25a8','#e6d4ff'
s=f'<circle cx="200" cy="200" r="180" fill="#f1e8ff" stroke="{OUT}" stroke-width="6"/>'
for k in range(8):
    ang=math.radians(100+k*45)
    sx,sy=200+math.cos(ang)*40,240+math.sin(ang)*20
    ex,ey=200+math.cos(ang)*150,215+math.sin(ang)*150
    c1=(200+math.cos(ang+0.6)*90,230+math.sin(ang+0.6)*90)
    c2=(200+math.cos(ang-0.4)*140,215+math.sin(ang-0.4)*140)
    if 230<(math.degrees(ang)%360)<310: continue
    s+=tentacle((sx,sy),[(c1,c2,(ex,ey))],34,8,F,SU,side=1,n=40)
s+=f'<ellipse cx="200" cy="240" rx="44" ry="20" fill="{F}"/>'
s+=head(200,165,90,95,F,SH)
s+=f'<ellipse cx="172" cy="200" rx="20" ry="23" fill="#fff" stroke="{OUT}" stroke-width="5"/><ellipse cx="228" cy="200" rx="20" ry="23" fill="#fff" stroke="{OUT}" stroke-width="5"/><circle cx="176" cy="205" r="9" fill="{OUT}"/><circle cx="224" cy="205" r="9" fill="{OUT}"/>'
s+=f'<path d="M150 178 L 190 188 M250 178 L 210 188" stroke="{OUT}" stroke-width="8" stroke-linecap="round"/><path d="M182 238 Q 200 248 218 236" fill="none" stroke="{OUT}" stroke-width="5" stroke-linecap="round"/>'
s+=f'<path d="M150 100 C 160 84, 176 76, 192 74" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="7" stroke-linecap="round"/>'
V.append(SVG(s,'D – „Emblem“: Logo im Kreis'))
open('/tmp/claude-0/k3/sheet.html','w').write('<html><body style="margin:0;background:#f4f1f8;display:grid;grid-template-columns:repeat(4,380px);gap:30px;padding:30px">'+''.join(V)+'</body></html>')
