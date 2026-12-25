"""AO3 读后感 - AO3 作品信息获取 API。"""

import os
import re
import logging
import requests
from urllib.parse import urlparse, urlunparse
from bs4 import BeautifulSoup
from flask import Flask, request, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# 检测阶段的长边上限：云端（Render 免费档 512MB 内存）用 960，全尺寸检测会 OOM；
# 本地电脑内存充足不限（4096 基本等同原图）。识别阶段仍用原图裁剪行图，保质量。
OCR_DET_LIMIT = int(os.environ.get('OCR_DET_LIMIT', '960' if os.environ.get('RENDER') else '4096'))

HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    'Sec-Ch-Ua': '"Google Chrome";v="125", "Chromium";v="125", "Not.A/Brand";v="24"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"macOS"',
}

CORS_PROXIES = [
    'https://corsproxy.io/?url=',
    'https://api.allorigins.win/raw?url=',
]

# ==================== AO3 Fetch ====================

def normalize_ao3_url(url):
    """只允许 AO3 官方作品页，避免服务器被用于请求任意地址。"""
    parsed = urlparse(url)
    if parsed.scheme != 'https' or parsed.hostname not in {'archiveofourown.org', 'www.archiveofourown.org'}:
        return None
    if not re.fullmatch(r'/works/\d+(?:/chapters/\d+)?/?', parsed.path):
        return None
    return urlunparse(('https', 'archiveofourown.org', parsed.path, '', parsed.query, ''))

def extract_work_id(url):
    match = re.search(r'/works/(\d+)', url)
    return int(match.group(1)) if match else None


def texts(elements):
    return [el.get_text(strip=True) for el in elements]


def parse_ao3_page(html, ao3_url):
    soup = BeautifulSoup(html, 'html.parser')

    title_el = soup.select_one('h2.title.heading a') or soup.select_one('h2.title.heading') or soup.select_one('h2.heading')
    title = title_el.get_text(strip=True) if title_el else ''

    author_el = soup.select_one('a[rel="author"]')
    author = author_el.get_text(strip=True) if author_el else ''

    fandom = texts(soup.select('dd.fandom.tags a.tag'))
    relationships = texts(soup.select('dd.relationship.tags a.tag'))
    characters = texts(soup.select('dd.character.tags a.tag'))
    freeform_tags = texts(soup.select('dd.freeform.tags a.tag'))

    rating_el = soup.select_one('dd.rating.tags a.tag') or soup.select_one('dd.rating')
    rating = rating_el.get_text(strip=True) if rating_el else ''
    warnings = texts(soup.select('dd.warning.tags a.tag'))
    cats = texts(soup.select('dd.category.tags a.tag'))
    category = cats[0] if cats else ''

    summary_el = soup.select_one('div.summary blockquote.userstuff') or soup.select_one('blockquote.userstuff.summary')
    summary = summary_el.get_text('\n', strip=True) if summary_el else ''

    word_count = _dd_text(soup, 'dd.words')
    chapters = _dd_text(soup, 'dd.chapters')
    language = _dd_text(soup, 'dd.language')
    published = _dd_text(soup, 'dd.published')
    status = _dd_text(soup, 'dd.status')

    if not status and chapters:
        parts = chapters.split('/')
        if len(parts) == 2:
            status = 'Completed' if parts[0] == parts[1] else 'In Progress'

    return {
        'title': title,
        'author': author,
        'fandom': fandom,
        'relationships': relationships,
        'characters': characters,
        'freeformTags': freeform_tags,
        'rating': rating,
        'warnings': warnings,
        'category': category,
        'summary': summary,
        'wordCount': word_count,
        'chapters': chapters,
        'status': status,
        'language': language,
        'published': published,
        'ao3Url': ao3_url,
        'workId': str(extract_work_id(ao3_url) or ''),
    }


def _dd_text(soup, selector):
    el = soup.select_one(selector)
    return el.get_text(strip=True) if el else ''


def fetch_direct(url):
    """策略 1: 直接请求 AO3"""
    resp = requests.get(url, headers=HEADERS, timeout=25, allow_redirects=False)
    if resp.status_code == 200:
        return resp.text
    raise Exception(f'HTTP {resp.status_code}')


def fetch_cloudscraper(url):
    """策略 2: 使用 cloudscraper 绕过 Cloudflare"""
    try:
        import cloudscraper
        scraper = cloudscraper.create_scraper()
        resp = scraper.get(url, timeout=30, allow_redirects=False)
        if resp.status_code == 200:
            return resp.text
        raise Exception(f'Cloudscraper HTTP {resp.status_code}')
    except ImportError:
        raise Exception('cloudscraper 未安装')
    except Exception as e:
        raise Exception(f'Cloudscraper 失败: {str(e)}')


def fetch_via_proxy(url):
    """策略 3: 通过 CORS 代理获取"""
    for proxy in CORS_PROXIES:
        try:
            resp = requests.get(proxy + url, timeout=25)
            if resp.status_code == 200 and resp.text:
                return resp.text
        except Exception:
            continue
    raise Exception('所有代理均不可用')


@app.route('/api/fetch')
def fetch_work():
    url = request.args.get('url', '').strip()
    if not url:
        return jsonify({'ok': False, 'error': '缺少 url 参数'}), 400

    url = normalize_ao3_url(url)
    if not url:
        return jsonify({'ok': False, 'error': '只支持 AO3 官方 HTTPS 作品链接'}), 400

    work_id = extract_work_id(url)
    if not work_id:
        return jsonify({'ok': False, 'error': '无法从 URL 提取作品 ID'}), 400

    logger.info(f'Fetching work {work_id}')

    html = None
    errors = []

    for name, fetcher in [
        ('direct', fetch_direct),
        ('cloudscraper', fetch_cloudscraper),
        ('proxy', fetch_via_proxy),
    ]:
        try:
            logger.info(f'Trying strategy: {name}')
            html = fetcher(url)
            logger.info(f'Strategy {name} succeeded')
            break
        except Exception as e:
            errors.append(f'{name}: {e}')
            logger.warning(f'Strategy {name} failed: {e}')

    if not html:
        return jsonify({
            'ok': False,
            'error': f'所有获取方式均失败: {"; ".join(errors)}',
        }), 502

    try:
        data = parse_ao3_page(html, url)
        if not data['title'] and not data['author']:
            return jsonify({'ok': False, 'error': '无法解析页面内容，作品可能已删除或需要登录'}), 404
        logger.info(f'Success: "{data["title"]}" by {data["author"]}')
        return jsonify({'ok': True, 'data': data})
    except Exception as e:
        logger.error(f'Parse error: {e}')
        return jsonify({'ok': False, 'error': f'解析失败: {str(e)}'}), 500


# ==================== RapidOCR ====================

_ocr_engine = None


def get_ocr_engine():
    """懒加载 RapidOCR 单例（首次调用需加载模型，之后复用）。

    - text_score=0.3：默认 0.5 会丢弃低置信度单字行（如换行标题单独一行的"尔"）。
    - det_limit_side_len/type：检测阶段限制长边，显著降低推理内存峰值（512MB 环境必需）。
      注意 rapidocr 1.2.3 传 det_* 参数时必须带 det_model_path 键（null 用默认模型）。
    - use_angle_cls=False：截图方向恒正，省一次方向分类推理。
    """
    global _ocr_engine
    if _ocr_engine is None:
        from rapidocr_onnxruntime import RapidOCR
        _ocr_engine = RapidOCR(
            text_score=0.3,
            det_limit_side_len=OCR_DET_LIMIT,
            det_limit_type='max',
            use_angle_cls=False,
            det_model_path=None,
        )
    return _ocr_engine


@app.route('/api/ocr', methods=['POST'])
def ocr_images():
    """接收 base64 图片列表，返回每张图的行级识别结果（文本 + bbox）。"""
    data = request.get_json(silent=True) or {}
    images = data.get('images')
    if not images or not isinstance(images, list):
        return jsonify({'ok': False, 'error': '缺少 images 参数'}), 400
    if len(images) > 5:
        return jsonify({'ok': False, 'error': '一次最多识别 5 张截图'}), 400

    import base64
    import cv2
    import numpy as np

    try:
        engine = get_ocr_engine()
    except ImportError as e:
        return jsonify({'ok': False, 'error': f'OCR 引擎未安装: {e}'}), 501

    pages = []
    for b64 in images:
        try:
            if isinstance(b64, str) and ',' in b64[:64]:
                b64 = b64.split(',', 1)[1]
            img_bytes = base64.b64decode(b64)
            arr = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
            if arr is None:
                raise ValueError('图片解码失败')

            result, _ = engine(arr)
            lines = []
            for item in (result or []):
                box, text, score = item[0], item[1], item[2]
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                lines.append({
                    'text': str(text),
                    'score': round(float(score), 3),
                    'bbox': {
                        'x0': round(min(xs)), 'y0': round(min(ys)),
                        'x1': round(max(xs)), 'y1': round(max(ys)),
                    },
                })
            pages.append({'ok': True, 'lines': lines})
        except Exception as e:
            logger.warning(f'OCR 单张失败: {e}')
            pages.append({'ok': False, 'error': str(e)})

    return jsonify({'ok': True, 'pages': pages})


@app.route('/api/health')
def health():
    return jsonify({'ok': True, 'status': 'running'})


if __name__ == '__main__':
    # macOS：5000 被 AirPlay Receiver 占用，5001 常被遗留服务占用，故使用 5002。
    app.run(debug=True, host='0.0.0.0', port=5002)
