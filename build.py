#!/usr/bin/env python3
"""
重建发布版：把 src/ 的源码与合成音频样例同步到 dist/。

用法：
    python build.py
产物 dist/ 即可被 `python lab.py dist` 直接托管，也是 Docker 镜像 COPY 的目录。
"""
from pathlib import Path
from shutil import copyfile, copytree, rmtree

ROOT = Path(__file__).resolve().parent
SRC = ROOT / 'src'
DST = ROOT / 'dist'


def main():
    if DST.exists():
        rmtree(DST)
    copytree(SRC, DST)
    # 标记构建完成，便于 README / 验证核对
    (DST / 'BUILT-BY').write_text('python build.py\n', encoding='utf-8')
    print(f'rebuilt {DST} from {SRC}')


if __name__ == '__main__':
    main()
