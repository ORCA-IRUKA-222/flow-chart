"""Mozc（Google 日本語入力のオープンソース版）の辞書から、アプリ用の小さな単語リストを作る。

使い方:
  1. https://github.com/google/mozc/tree/master/src/data/dictionary_oss から
     dictionary00.txt 〜 dictionary09.txt と README.txt をダウンロードする
  2. python3 tools/build_dictionary.py <ダウンロードしたフォルダ> [語数]

出力: public/dict/words.txt（1行に「言葉<TAB>コスト」。コストが小さいほどよく使う言葉）
      public/dict/LICENSE.txt（辞書のライセンス。配布するときに必ず同梱する）
"""
import glob
import os
import re
import sys

src = sys.argv[1]
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 70000
out_dir = os.path.join(os.path.dirname(__file__), '..', 'public', 'dict')

JP = re.compile(r'[ぁ-ヿ㐀-鿿]')
best = {}
for path in sorted(glob.glob(os.path.join(src, 'd*.txt'))):
    with open(path, encoding='utf-8') as f:
        for line in f:
            parts = line.rstrip('\n').split('\t')
            if len(parts) < 5:
                continue
            surface = parts[4]
            try:
                cost = int(parts[3])
            except ValueError:
                continue
            if not (1 <= len(surface) <= 12) or not JP.search(surface) or '\t' in surface:
                continue
            if surface not in best or cost < best[surface]:
                best[surface] = cost

words = sorted(best.items(), key=lambda kv: (kv[1], kv[0]))[:limit]
os.makedirs(out_dir, exist_ok=True)
with open(os.path.join(out_dir, 'words.txt'), 'w', encoding='utf-8') as f:
    for w, c in words:
        f.write(f'{w}\t{c}\n')

readme = open(os.path.join(src, 'readme.txt'), encoding='utf-8').read()
with open(os.path.join(out_dir, 'LICENSE.txt'), 'w', encoding='utf-8') as f:
    f.write('この単語リストは、Mozc（Google 日本語入力のオープンソース版）の辞書\n')
    f.write('https://github.com/google/mozc/tree/master/src/data/dictionary_oss から作成しています。\n')
    f.write('元の辞書のライセンスは以下のとおりです。\n\n')
    f.write(readme)
print(f'{len(words)} words, max cost {words[-1][1]}')
