# Neue Requisiten (200er Koordinaten wie requisiten.py, Ausgabe in krakenArt.ts mit scale(2))
O='#2e1752'
def R(x,y,w,h,fill,rx=6,sw=5): return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{O}" stroke-width="{sw}"/>'
def L(d,c=O,w=5): return f'<path d="{d}" fill="none" stroke="{c}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>'
def C(x,y,r,fill,sw=5): return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{fill}" stroke="{O}" stroke-width="{sw}"/>'
def P(d,fill,sw=5): return f'<path d="{d}" fill="{fill}" stroke="{O}" stroke-width="{sw}" stroke-linejoin="round"/>'
NEW={}
# Wartung: Schraubenschlüssel schräg über der Schulter + Zahnrad
gear=''.join(f'<rect x="{-4}" y="{-24}" width="8" height="10" rx="2" fill="#c9ccd3" stroke="{O}" stroke-width="4" transform="translate(168 70) rotate({a})"/>' for a in range(0,360,45))
NEW['wrench']=('main','hold', gear+C(168,70,15,'#c9ccd3')+C(168,70,6,'#ffffff',4)+
  '<g transform="rotate(-40 160 128)">'+P('M150 84 a 14 14 0 1 0 20 0 l -4 10 h -12 Z','#9aa3ad')+R(154,96,12,62,'#9aa3ad',4)+P('M150 172 a 14 14 0 1 1 20 0 l -4 -10 h -12 Z','#9aa3ad')+'</g>')
# Unfall: Warndreieck hochgehalten, kleines Auto mit Beule
NEW['crash']=('main','hold', P('M160 58 l 34 60 h -68 Z','#ff3b30')+P('M160 78 l 18 32 h -36 Z','#ffffff',3)+L('M160 88 v 12','#ff3b30',5)+'<circle cx="160" cy="106" r="2.5" fill="#ff3b30"/>'+'<g transform="translate(-12 2)">'+
  P('M140 156 c 0 -8 6 -12 14 -12 h 14 l 10 -10 h 14 l 2 6 l -6 4 l 6 4 v 18 h -54 Z','#5aa9ff')+C(152,168,7,'#3b3f4a',4)+C(182,168,7,'#3b3f4a',4)+L('M188 140 l 6 -4 M190 150 l 7 0','#ff9500',3)+'</g>')
# Feststellung: Lupe mit Ausrufezeichen, Helm
NEW['alert']=('hat','hold', C(158,104,24,'#e8f6ff')+L('M176 122 l 22 22',O,12)+L('M176 122 l 22 22','#b07a3c',6)+L('M158 90 v 14','#ff3b30',7)+'<circle cx="158" cy="116" r="4" fill="#ff3b30"/>')
# Personenschaden: Erste-Hilfe-Koffer (grün, weißes Kreuz)
NEW['firstaid']=('main','hold', R(140,72,22,12,'none',5,5)+R(124,82,76,58,'#1fa34a',10)+P('M154 96 h 16 v 10 h 10 v 16 h -10 v 10 h -16 v -10 h -10 v -16 h 10 Z','#ffffff',4))
# Vorsorge: Herz mit Pulslinie
NEW['heart']=('main','hold', P('M160 152 C 120 124, 116 92, 136 82 C 148 76, 158 84, 160 92 C 162 84, 172 76, 184 82 C 204 92, 200 124, 160 152 Z','#ff4d6d')+L('M128 112 h 14 l 6 -12 l 8 24 l 6 -14 h 26','#ffffff',5))
import json
json.dump(NEW, open('/tmp/claude-0/k5/neu.json','w'))
