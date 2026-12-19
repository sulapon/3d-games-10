#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
單檔 HTML 3D 遊戲建置器
------------------------------------------------------------
用法：
    python3 _共用/建置_內嵌.py <遊戲資料夾>

輸入：
    <遊戲資料夾>/遊戲.html.in      ← 遊戲原始碼（含佔位符）
    <遊戲資料夾>/資源清單.json      ← {"assets": {"鍵名": "glb 絕對或相對路徑"}}

佔位符（寫在 .html.in 裡）：
    <!--LIB:three-->     three.min.js
    <!--LIB:gltf-->      GLTFLoader.js
    <!--LIB:skel-->      SkeletonUtils.js
    <!--LIB:engine-->    引擎.js（共用骨架）
    <!--ASSETS-->        所有 GLB 以 base64 注入 window.GLB_B64

輸出：
    <遊戲資料夾>/遊戲.html          ← 完全離線單檔
"""
import base64
import json
import os
import re
import sys

共用 = os.path.dirname(os.path.abspath(__file__))
專案根 = os.path.dirname(共用)

# 手機相容補丁：保證主畫布用 CSS 填滿視窗（避免 DPR 放大造成角色跑到右下角），
# 並在網址列收合／旋轉／視窗高度變化時重新計算。
手機補丁 = r'''
<style id="mobile-fit">
html{-webkit-text-size-adjust:100%}
#app{position:fixed;inset:0;overflow:hidden}
#app>canvas{position:absolute;left:0;top:0;width:100%!important;height:100%!important;display:block;touch-action:none}
button,[role=button],.btn{touch-action:manipulation}
</style>
<script>
(function(){
  function fit(){
    var app=document.getElementById('app');
    if(!app) return;
    var n=0;
    for(var i=0;i<app.children.length;i++){
      var c=app.children[i];
      if(c.tagName!=='CANVAS') continue;
      c.style.width='100%'; c.style.height='100%'; c.style.display='block';
      c.style.touchAction='none'; n++;
    }
    return n;
  }
  var t=null;
  function refit(){
    fit();
    clearTimeout(t);
    t=setTimeout(function(){ window.dispatchEvent(new Event('resize')); },60);
  }
  window.addEventListener('load',refit);
  setTimeout(refit,120); setTimeout(refit,600); setTimeout(refit,1500);
  window.addEventListener('orientationchange',function(){setTimeout(refit,220);setTimeout(refit,700)});
  if(window.visualViewport){
    window.visualViewport.addEventListener('resize',refit);
    window.visualViewport.addEventListener('scroll',refit);
  }
  document.addEventListener('gesturestart',function(e){e.preventDefault()});
  // 診斷 hook：驗收用
  window.__FIT=function(){
    var app=document.getElementById('app');
    var c=app&&app.querySelector('canvas');
    if(!c) return {ok:false};
    var r=c.getBoundingClientRect();
    return {ok:true,cssW:Math.round(r.width),cssH:Math.round(r.height),
            winW:window.innerWidth,winH:window.innerHeight,
            bufW:c.width,bufH:c.height,dpr:window.devicePixelRatio};
  };
})();
</script>
'''
函式庫 = {
    'three': os.path.join(共用, 'three.min.js'),
    'gltf': os.path.join(共用, 'GLTFLoader.js'),
    'skel': os.path.join(共用, 'SkeletonUtils.js'),
    'engine': os.path.join(共用, '引擎.js'),
}


def 讀(path):
    with open(path, 'r', encoding='utf-8') as f:
        return f.read()


def main():
    if len(sys.argv) < 2:
        print('用法: 建置_內嵌.py <遊戲資料夾>')
        return 2
    遊戲夾 = os.path.abspath(sys.argv[1])
    模板 = os.path.join(遊戲夾, '遊戲.html.in')
    清單路徑 = os.path.join(遊戲夾, '資源清單.json')
    if not os.path.exists(模板):
        print('✗ 找不到 ' + 模板)
        return 2

    html = 讀(模板)

    # 0) 先檢查模板本身的殘留樣板變數（函式庫內容不列入）
    可疑 = set(re.findall(r'__[A-Z_]{3,}__', html))
    if 可疑:
        print('✗ 模板殘留樣板變數: ' + ', '.join(sorted(可疑)))
        return 2

    # 1) 注入函式庫
    for 名, 路徑 in 函式庫.items():
        佔位 = '<!--LIB:%s-->' % 名
        if 佔位 not in html:
            continue
        if not os.path.exists(路徑):
            print('✗ 缺少函式庫 ' + 路徑)
            return 2
        內容 = 讀(路徑)
        # 避免 </script> 提前收尾
        內容 = 內容.replace('</script>', '<\\/script>')
        html = html.replace(佔位, '<script>/* %s */\n%s\n</script>' % (名, 內容))

    # 2) 注入 GLB
    清單 = {}
    if os.path.exists(清單路徑):
        清單 = json.loads(讀(清單路徑)).get('assets', {})
    片段 = []
    總位元 = 0
    for 鍵, 相對 in 清單.items():
        路徑 = 相對 if os.path.isabs(相對) else os.path.normpath(os.path.join(專案根, 相對))
        if not os.path.exists(路徑):
            print('✗ 缺少資源 %s -> %s' % (鍵, 路徑))
            return 2
        with open(路徑, 'rb') as f:
            b = f.read()
        總位元 += len(b)
        片段.append('"%s":"%s"' % (鍵, base64.b64encode(b).decode('ascii')))
        print('  資源 %-12s %7.1f KB  %s' % (鍵, len(b) / 1024, os.path.basename(路徑)))
    資產 = '<script>window.GLB_B64={%s};</script>' % ','.join(片段) if 片段 else '<script>window.GLB_B64={};</script>'
    html = html.replace('<!--ASSETS-->', 資產)

    # 3) 檢查殘留佔位符
    殘留 = re.findall(r'<!--(?:LIB:[a-z]+|ASSETS)-->', html)
    if 殘留:
        print('✗ 未處理的佔位符: ' + ', '.join(sorted(set(殘留))))
        return 2

    # 4) 手機相容補丁（每款都注入，最後才跑，保證 canvas 填滿視窗）
    html = html.replace('</body>', 手機補丁 + '\n</body>')

    輸出 = os.path.join(遊戲夾, '遊戲.html')
    with open(輸出, 'w', encoding='utf-8') as f:
        f.write(html)
    print('✓ 輸出 %s  %.2f MB（GLB 原始 %.2f MB）' % (
        os.path.basename(輸出), os.path.getsize(輸出) / 1048576, 總位元 / 1048576))
    return 0


if __name__ == '__main__':
    sys.exit(main())
