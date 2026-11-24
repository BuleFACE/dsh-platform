import base64, hashlib, os, sys, time, urllib.request

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
URL = "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz"
OUT = os.path.join(REPO_ROOT, 'vendor', 'xlsx-0.20.3.tgz')
EXPECTED = "oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA=="

os.makedirs(os.path.dirname(OUT), exist_ok=True)

for attempt in range(1, 6):
    have = os.path.getsize(OUT) if os.path.exists(OUT) else 0
    req = urllib.request.Request(URL, headers={"Range": f"bytes={have}-", "User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            total = None
            cr = resp.headers.get("Content-Range")
            if cr and "/" in cr:
                total = int(cr.split("/")[-1])
            elif resp.headers.get("Content-Length"):
                total = have + int(resp.headers["Content-Length"])
            mode = "ab" if resp.status == 206 else "wb"
            if resp.status != 206:
                have = 0
            with open(OUT, mode) as f:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    f.write(chunk)
                    have += len(chunk)
                    if total:
                        sys.stdout.write(f"\r{have}/{total} ({have*100//total}%)")
                        sys.stdout.flush()
        print(f"\nattempt {attempt} done, size={have}")
        if total and have >= total:
            break
    except Exception as e:
        print(f"\nattempt {attempt} error: {e}")
        time.sleep(3)

size = os.path.getsize(OUT)
digest = base64.b64encode(hashlib.sha512(open(OUT, "rb").read()).digest()).decode()
print(f"final size={size}\nsha512={digest}\nmatch={digest == EXPECTED}")
