#!/usr/bin/env python3
"""
沟通板语音 · 本人声音拼合表达 — 修复版服务端
=================================================

只用 Python 标准库，承担三件事：
  1. 静态托管构建产物（/、/app.js、/clip-1..4.wav 等）；
  2. 人为复现“受控网络”：中段录音 /clip-2.wav 延迟 700ms 才返回，
     于是播放器会先拿到下一段（clip-3），必须严格按词序等待、不得提前播；
  3. 撤回通道：本人屏 POST /revoke 后，向所有搭档屏 SSE(/events) 推送撤回，
     并保存已撤回集合供后连入的搭档屏补状态（/revocations）。

兼容附件的接口：GET /permission、POST /revoke、POST /publish、/complete。

用法：
    python lab.py dist                      # 随机端口，打印地址后常驻（同附件）
    python lab.py dist --host 0.0.0.0 --port 8080
"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from threading import Thread, Lock
from time import sleep
from urllib.parse import urlsplit


CLIP_DELAYS = {'/clip-2.wav': 0.70}   # 复现“受控网络下中段会晚到”


def _sse(event, data):
    return f'event: {event}\ndata: {data}\n\n'


def make_handler(root: Path, state: dict, lock: Lock):
    root = Path(root).resolve()

    def broadcast(sentence):
        payload = json.dumps({'sentence': sentence}, ensure_ascii=False)
        with lock:
            state['event_seq'] += 1
            for q in list(state['subscribers']):
                q.append((state['event_seq'], _sse('revoke', payload)))

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(root), **kwargs)

        def log_message(self, *_):
            pass

        def end_headers(self):
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Access-Control-Allow-Origin', '*')
            super().end_headers()

        def reply(self, value, status=200):
            data = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            name = urlsplit(self.path).path
            try:
                if name == '/healthz':
                    return self.reply({'ok': True})
                if name == '/permission':
                    return self.reply(len(state['revoked']) == 0)   # 兼容附件
                if name == '/revocations':
                    return self.reply(sorted(state['revoked']))
                if name == '/clips':
                    manifest = {}
                    for i in (1, 2, 3, 4):
                        p = root / f'clip-{i}.wav'
                        if p.exists():
                            manifest[f'clip-{i}'] = {
                                'bytes': p.stat().st_size,
                                'delayMs': int(CLIP_DELAYS.get(f'/clip-{i}.wav', 0.0) * 1000),
                            }
                    return self.reply(manifest)
                if name == '/events':
                    return self.stream_events()
                delay = CLIP_DELAYS.get(name, 0.0)
                if delay:
                    sleep(delay)   # 中段录音晚到
                super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass

        def stream_events(self):
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'keep-alive')
            self.end_headers()
            q = []
            with lock:
                state['subscribers'].append(q)
            try:
                snap = sorted(state['revoked'])
                if snap:
                    self.wfile.write(_sse('snapshot', json.dumps(snap)).encode())
                    self.wfile.flush()
                while True:
                    moved = False
                    while q:
                        _, msg = q.pop(0)
                        self.wfile.write(msg.encode())
                        self.wfile.flush()
                        moved = True
                    if not moved:
                        sleep(0.1)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
                pass
            finally:
                with lock:
                    try:
                        state['subscribers'].remove(q)
                    except ValueError:
                        pass

        def do_POST(self):
            name = urlsplit(self.path).path
            try:
                length = int(self.headers.get('Content-Length') or 0)
                raw = self.rfile.read(length) if length else b''
                body = {}
                if raw:
                    try:
                        body = json.loads(raw.decode('utf-8'))
                    except json.JSONDecodeError:
                        body = {}
                if name == '/revoke':
                    sentence = None
                    if isinstance(body, dict):
                        sentence = body.get('sentence')
                    elif raw:
                        sentence = raw.decode('utf-8', 'replace').strip().strip('"')
                    if sentence is None:
                        sentence = 'A'
                    if sentence == 4:
                        sentence = 'B'
                    with lock:
                        state['revoked'].add(sentence)
                    broadcast(sentence)
                    return self.reply({'ok': True, 'revoked': sorted(state['revoked'])})
                if name == '/publish':   # 兼容附件
                    return self.reply(2)
                if name == '/complete':  # 兼容附件
                    return self.reply(1)
                if name == '/reset':    # 仅本地/验证用：清空撤回集合
                    with lock:
                        state['revoked'].clear()
                    return self.reply({'ok': True})
                self.send_error(404)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass

    return Handler


def serve(root, host='127.0.0.1', port=0):
    state = {'revoked': set(), 'subscribers': [], 'event_seq': 0}
    lock = Lock()
    handler = make_handler(root, state, lock)
    with ThreadingHTTPServer((host, port), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://{host}:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


def main(argv):
    root = Path(argv[1] if len(argv) > 1 else 'dist')
    host, port = '127.0.0.1', 0
    args = argv[2:]
    i = 0
    while i < len(args):
        if args[i] == '--port' and i + 1 < len(args):
            port = int(args[i + 1]); i += 2
        elif args[i] == '--host' and i + 1 < len(args):
            host = args[i + 1]; i += 2
        else:
            i += 1
    for url in serve(root, host, port):
        print(url, flush=True)
        from threading import Event
        Event().wait()


if __name__ == '__main__':
    main(sys.argv)
