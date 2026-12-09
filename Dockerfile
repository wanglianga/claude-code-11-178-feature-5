# 沟通板语音 · 本人声音拼合表达（修复版）
#
# 仅依赖 Python 标准库：静态托管 + 中段录音延迟注入 + 撤回 SSE。
# 前端为原生 ES Module，无构建步骤；源码在 src/，发布版由 build.py 重建。
FROM python:3.12-slim

WORKDIR /app

COPY lab.py ./lab.py
COPY build.py ./build.py
COPY src ./src
COPY assets ./assets

# 镜像内按 Dockerfile 自身步骤重建 dist，保证“可重建源码”可复现
RUN python build.py

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).status == 200 else 1)"

CMD ["python", "lab.py", "dist", "--host", "0.0.0.0", "--port", "8080"]
