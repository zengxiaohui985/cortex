import re,unicodedata

def screen(raw,rows=35,cols=130):
 cells=[[' ']*cols for _ in range(rows)];r=c=0;s=raw.decode('utf8','replace');i=0
 while i<len(s):
  ch=s[i];i+=1
  if ch=='\x1b':
   if i>=len(s):break
   kind=s[i];i+=1
   if kind=='[':
    m=re.match(r'([0-?]*)([ -/]*)([@-~])',s[i:])
    if not m:continue
    i+=len(m[0]);param,_,cmd=m.groups();a=[int(v) if v.isdigit() else 0 for v in param.lstrip('?').split(';')];n=a[0] or 1
    if cmd in 'Hf':r=max(0,min(rows-1,(a[0] or 1)-1));c=max(0,min(cols-1,(a[1] if len(a)>1 and a[1] else 1)-1))
    elif cmd=='A':r=max(0,r-n)
    elif cmd=='B':r=min(rows-1,r+n)
    elif cmd=='C':c=min(cols-1,c+n)
    elif cmd=='D':c=max(0,c-n)
    elif cmd=='G':c=min(cols-1,n-1)
    elif cmd=='d':r=min(rows-1,n-1)
    elif cmd=='J':
     if a[0] in (2,3):cells=[[' ']*cols for _ in range(rows)]
     elif a[0]==0:
      cells[r][c:]=[' ']*(cols-c)
      for rr in range(r+1,rows):cells[rr]=[' ']*cols
    elif cmd=='K':
     if a[0]==2:cells[r]=[' ']*cols
     elif a[0]==0:cells[r][c:]=[' ']*(cols-c)
     elif a[0]==1:cells[r][:c+1]=[' ']*(c+1)
    elif cmd=='X':cells[r][c:min(cols,c+n)]=[' ']*min(n,cols-c)
   elif kind in ']P_^':
    m=re.search(r'\x07|\x1b\\',s[i:]);i=len(s) if not m else i+m.end()
   elif kind in '()':i+=1
   continue
  if ch=='\r':c=0;continue
  if ch=='\n':r=min(rows-1,r+1);continue
  if ch=='\b':c=max(0,c-1);continue
  if ch<' ' or unicodedata.combining(ch):continue
  if c>=cols:c=0;r=min(rows-1,r+1)
  cells[r][c]=ch;c+=2 if unicodedata.east_asian_width(ch) in 'WF' else 1
 return '\n'.join(''.join(row) for row in cells)
if __name__=='__main__':
 from pathlib import Path
 import sys
 print(screen(Path(sys.argv[1]).read_bytes()))
