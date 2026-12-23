"""API para bots: descarga TikTok en la mejor calidad disponible.

Instalar:  pip install fastapi uvicorn yt-dlp
           uv tool install tikorgzo      (opcional; Python 3.12+ y Google Chrome)
           ffmpeg/ffprobe instalado en el sistema
Ejecutar:  API_KEY=tu_clave TIKWM_API_KEY=tu_clave_tikwm uvicorn tiktok_api:app
Usar:      GET /download?url=...   con la cabecera  x-api-key
"""
import hashlib, hmac, json, math, os, re, shutil, subprocess, threading, time
from pathlib import Path
from urllib.parse import urlencode, urljoin, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import FileResponse

API_KEY = os.environ["API_KEY"]
TIKWM_KEY = os.environ.get("TIKWM_API_KEY", "")
TIKWM_DEV_URL = os.environ.get("TIKWM_API_URL", "https://api.tikwmapi.com/")
TIKWM_KEY_HEADER = os.environ.get("TIKWM_KEY_HEADER", "x-tikwmapi-key")
CACHE = Path("cache")
HOSTS = {"tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"}
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36"
MAX_BYTES = int(os.environ.get("MAX_DOWNLOAD_MB", "1024")) * 1048576
lock = threading.Lock()  # una descarga a la vez (límite de TikWM)
app = FastAPI()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # la clave de TikWM no se reenvía a otro host


def run(cmd):
    try:
        subprocess.run(cmd, timeout=180, check=False)
    except (subprocess.TimeoutExpired, OSError) as e:
        print("Fallo:", cmd[0], e)


def api_links(url):
    """Enlaces de TikWM (original, hdplay, play). Primero la API de desarrollador."""
    endpoints = []
    if TIKWM_KEY:
        endpoints.append((TIKWM_DEV_URL, {TIKWM_KEY_HEADER: TIKWM_KEY}))
    endpoints.append(("https://www.tikwm.com/api/", {}))
    for base, extra in endpoints:
        if not base.startswith("https://"):
            continue
        try:
            req = Request(base + "?" + urlencode({"url": url, "hd": 1}),
                          headers={"User-Agent": UA, **extra})
            with build_opener(NoRedirect).open(req, timeout=20) as r:
                body = json.load(r)
            if body.get("code") != 0:
                raise ValueError(body.get("msg"))
            data = body["data"]
            text = json.dumps(body).replace("\\/", "/")
            vid = str(data.get("id") or "")
            original = re.search(
                rf'https://(?:[\w-]+\.)*tokcdn\.com/[^\s"\\?]*{vid}_original\.mp4[^\s"\\]*',
                text) if vid else None
            links = [original.group(0)] if original else []
            links += [urljoin("https://www.tikwm.com", data[k]) for k in ("hdplay", "play") if data.get(k)]
            if links:
                return list(dict.fromkeys(links))
        except Exception as e:  # cualquier fallo pasa al siguiente proveedor
            print("TikWM falló:", type(e).__name__, str(e)[:100])
            time.sleep(1.1)
    return []


def save(link, path):
    if not link.startswith("https://"):
        return
    part = path.with_suffix(".part")
    try:
        with urlopen(Request(link, headers={"User-Agent": UA}), timeout=60) as r, part.open("wb") as f:
            size = 0
            while chunk := r.read(1 << 20):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError("archivo demasiado grande")
                f.write(chunk)
        part.replace(path)
    except Exception as e:
        print("Descarga fallida:", type(e).__name__, str(e)[:100])
        part.unlink(missing_ok=True)


def rate(value):
    try:
        n, d = map(float, value.split("/"))
        return n / d if d else 0
    except (ValueError, AttributeError):
        return 0


def probe(path):
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=width,height,avg_frame_rate,bit_rate:format=duration", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=30)
        data = json.loads(out.stdout)
        s = data["streams"][0]
        size = path.stat().st_size
        duration = float(data.get("format", {}).get("duration") or 0)
        bitrate = int(s.get("bit_rate") or 0) or (int(size * 8 / duration) if duration else 0)
        return {"res": min(s["width"], s["height"]), "fps": rate(s.get("avg_frame_rate")),
                "bitrate": bitrate, "original": path.stem.endswith("_original")}
    except (ValueError, KeyError, IndexError, OSError, subprocess.TimeoutExpired):
        return None


def tier(res):
    for floor, name in ((2100, 2160), (1400, 1440), (1060, 1080), (700, 720), (520, 540)):
        if res >= floor:
            return name
    return res


def score(q):
    """Igual que src/tiktokQuality.js."""
    t, fps = tier(q["res"]), q["fps"] or 30
    ok = q["res"] <= 2200 and fps <= (60.5 if t >= 1440 else 120.5)
    return (ok, t, fps >= 14.5, q["bitrate"] * math.sqrt(fps), q["original"], fps)


def candidates(folder):
    found = [(probe(p), p) for p in folder.rglob("*.mp4")]
    return [(q, p) for q, p in found if q]


def best(found):
    return max(found, key=lambda x: score(x[0]))


def meets_target(q):  # 1080p o más, dentro de los límites de fps
    s = score(q)
    return s[0] and s[1] >= 1080 and s[2]


def cache_key(url):
    m = re.search(r"/video/(\d{8,})", url)
    return m.group(1) if m else hashlib.sha256(url.split("?")[0].encode()).hexdigest()[:20]


def fetch(url):
    folder = CACHE / cache_key(url)
    with lock:
        if not (folder / ".done").exists() or not candidates(folder):
            api, orgzo, ytdlp = folder / "api", folder / "tikorgzo", folder / "ytdlp"
            for d in (api, orgzo, ytdlp):
                d.mkdir(parents=True, exist_ok=True)
            links = api_links(url)
            for i, link in enumerate(links):
                suffix = "_original" if "_original.mp4" in link else ""
                save(link, api / f"{i}{suffix}.mp4")
            found = candidates(api)
            if not any(q["original"] for q, _ in found) and shutil.which("tikorgzo"):
                run(["tikorgzo", "-l", url, "--download-dir", str(orgzo)])
            found = candidates(folder)
            if not found or not meets_target(best(found)[0]):
                run(["yt-dlp", "-S", "res:2160,fps,br", "-o", str(ytdlp / "%(id)s.%(ext)s"), url])
            if candidates(folder):
                (folder / ".done").touch()
        found = candidates(folder)
    if not found:
        raise HTTPException(502, "No se pudo descargar el video")
    return best(found)


@app.get("/health")
def health():
    return {"ok": True, "tikwmDeveloperApi": bool(TIKWM_KEY)}


@app.get("/download")
def download(url: str, x_api_key: str = Header("")):
    if not hmac.compare_digest(x_api_key.encode(), API_KEY.encode()):
        raise HTTPException(401, "Clave incorrecta")
    u = urlparse(url)
    if u.scheme != "https" or u.hostname not in HOSTS:
        raise HTTPException(400, "Solo enlaces https de TikTok")
    q, path = fetch(url)
    return FileResponse(path, media_type="video/mp4", filename=f"tiktok-{cache_key(url)}.mp4", headers={
        "x-resolution": f'{q["res"]}p',
        "x-fps": str(round(q["fps"])),
        "x-bitrate": str(q["bitrate"]),
        "x-original": str(q["original"]).lower(),
        "x-meets-target": str(meets_target(q)).lower(),
    })
