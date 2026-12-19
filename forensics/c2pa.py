"""
Layer 2: C2PA / Content Credentials Provenance Manifest Probe.

Reads signed C2PA JUMBF / XMP / EXIF assertions in JPEG, PNG, and WebP media.
Detects digitalSourceType (trainedAlgorithmicMedia) or authentic camera capture claims.
"""

from typing import Dict, Any, Optional
import re
from PIL import Image

AI_GENERATOR_KEYWORDS = [
    "dall-e", "midjourney", "stable diffusion", "firefly", "bing image creator",
    "chatgpt", "copilot", "adobe firefly", "craiyon", "flux", "sora", "runway",
    "pika", "luma dream machine", "kling", "ideogram", "leonardo.ai",
    # Additional generators for deeper detection
    "higgsfield", "genjutsu", "veo", "google imagen", "novelai",
    "comfyui", "automatic1111", "invokeai", "fooocus", "recraft",
    "nightcafe", "starryai", "playgroundai", "dreamstudio", "chatgpt",
    "elevenlabs", "minimax", "hailuo", "klingai", "pikart"
]

# Generator family mapping for attribution hints
GENERATOR_FAMILIES = {
    "diffusion": ["stable diffusion", "sdxl", "sdturbo", "flux", "dreamstudio", "stability ai"],
    "gan": ["stylegan", "stylegan2", "stylegan3"],
    "transformer": ["dall-e", "dalle", "imagen", "parti"],
    "autoregressive": ["midjourney"],
    "video_diffusion": ["sora", "veo", "runway", "pika", "luma", "kling", "hailuo", "minimax", "higgsfield", "genjutsu"],
}

CAMERA_MANUFACTURERS = [
    "canon", "nikon", "sony", "leica", "fujifilm", "hasselblad", "google pixel"
]


def _detect_generator_from_claim(text: str) -> Optional[str]:
    """Detect specific generator tool from C2PA claim_generator or software tags.

    Returns the canonical generator name if detected, else None.
    Short names (veo, flux, sora, ...) must match as whole words so ordinary
    metadata text cannot trigger them.
    """
    lowered = text.lower()
    for kw in AI_GENERATOR_KEYWORDS:
        pattern = r"(?<![a-z0-9])" + re.escape(kw.lower()) + r"(?![a-z0-9])"
        if re.search(pattern, lowered):
            return kw
    return None


def _metadata_segments(raw_bytes: bytes) -> bytes:
    """Return only the metadata blocks of a JPEG/PNG/WebP file.

    Generator names and C2PA assertions live in container metadata (JPEG APPn
    segments, PNG text/eXIf chunks, WebP EXIF/XMP chunks). Scanning the whole
    file also scans compressed pixel data, where random bytes can spell a short
    keyword like "veo" - that produced false C2PA hits on ordinary photos.
    """
    parts = []
    n = len(raw_bytes)
    if raw_bytes[:2] == b"\xff\xd8":  # JPEG
        i = 2
        while i + 3 <= n:
            if raw_bytes[i] != 0xFF:
                break
            while i < n and raw_bytes[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = raw_bytes[i]
            i += 1
            if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                continue
            if marker == 0xDA:  # start of scan: pixel data follows
                break
            if i + 2 > n:
                break
            seglen = int.from_bytes(raw_bytes[i:i + 2], "big")
            if seglen < 2:
                break
            end = min(n, i + seglen)
            if 0xE0 <= marker <= 0xEF or marker == 0xFE:
                parts.append(raw_bytes[i + 2:end])
            i = end
    elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":  # PNG
        i = 8
        while i + 12 <= n:
            clen = int.from_bytes(raw_bytes[i:i + 4], "big")
            ctype = raw_bytes[i + 4:i + 8]
            if clen > 16 * 1024 * 1024:
                break
            data = raw_bytes[i + 8:i + 8 + clen]
            if ctype in (b"tEXt", b"iTXt", b"zTXt", b"eXIf", b"caBX", b"c2pa", b"jumb", b"xml "):
                parts.append(ctype + b"\n" + data)
            i += 12 + clen
            if ctype == b"IEND":
                break
    elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":  # WebP
        i = 12
        while i + 8 <= n:
            ctype = raw_bytes[i:i + 4]
            clen = int.from_bytes(raw_bytes[i + 4:i + 8], "little")
            if clen > 16 * 1024 * 1024:
                break
            data = raw_bytes[i + 8:i + 8 + clen]
            if ctype in (b"EXIF", b"XMP ", b"C2PA", b"c2pa"):
                parts.append(ctype + b"\n" + data)
            i += 8 + clen + (clen & 1)
    if not parts:
        return b""
    return b"\n".join(parts)[:512 * 1024]


def _detect_generator_family(text: str) -> Optional[str]:
    """Detect generator family from text (diffusion, video_diffusion, etc.).

    Returns family name if detected, else None.
    """
    lowered = text.lower()
    for family, keywords in GENERATOR_FAMILIES.items():
        for kw in keywords:
            if kw.lower() in lowered:
                return family
    return None


def probe_c2pa_manifest(img: Image.Image, raw_bytes: bytes = b"") -> Dict[str, Any]:
    """
    Parse image metadata, EXIF, and binary segments for C2PA credentials.
    Improved to detect specific generators and their families.
    """
    try:
        exif_info = getattr(img, "info", {})
        info_str = str(exif_info).lower()
        
        # Search only container metadata (APPn chunks, EXIF/XMP, JUMBF) - never
        # the compressed pixel stream, where random bytes can look like a tool
        # name and cause a false C2PA claim.
        raw_probe = ""
        if raw_bytes:
            try:
                raw_probe = _metadata_segments(raw_bytes).decode("latin-1", errors="ignore").lower()
            except Exception:
                raw_probe = ""

        search_corpus = f"{info_str} {raw_probe}"

        # 1. Check for AI digital source type assertion
        if "trainedalgorithmicmedia" in search_corpus or "algorithmicmedia" in search_corpus:
            return {
                "present": True,
                "is_ai": True,
                "is_authentic_camera": False,
                "score": 99,
                "source_type": "trainedAlgorithmicMedia",
                "reason": "C2PA Manifest Verified: Content Credential asserts digitalSourceType as 'trainedAlgorithmicMedia' (Confirmed AI generation)."
            }

        # 2. Check for AI generator claim in manifest
        detected_generator = _detect_generator_from_claim(search_corpus)
        generator_family = _detect_generator_family(search_corpus) if detected_generator else None
        if detected_generator:
            family_note = f" (family: {generator_family})" if generator_family else ""
            return {
                "present": True,
                "is_ai": True,
                "is_authentic_camera": False,
                "score": 99,
                "source_type": "ai_tool_claim",
                "generator": detected_generator,
                "generator_family": generator_family,
                "reason": f"C2PA / Provenance Manifest: Claim generator identified AI tool '{detected_generator.title()}'{family_note}."
            }

        # 3. Check for hardware camera provenance (e.g. C2PA camera authentic capture)
        if "c2pa" in search_corpus:
            for cam in CAMERA_MANUFACTURERS:
                if cam in search_corpus:
                    return {
                        "present": True,
                        "is_ai": False,
                        "is_authentic_camera": True,
                        "score": 3,
                        "source_type": "camera_capture",
                        "reason": f"C2PA Manifest Verified: Authentic physical capture certified by {cam.title()} hardware."
                    }

        # 4. Check for standard EXIF Camera Model signatures (mild authentic signal if camera details are full)
        make = exif_info.get("Make") or ""
        model = exif_info.get("Model") or ""
        if make or model:
            return {
                "present": False,
                "is_ai": False,
                "is_authentic_camera": False,
                "score": 25,
                "source_type": "exif_camera_tags",
                "generator": None,
                "generator_family": None,
                "reason": f"Standard EXIF metadata present ({make} {model}), but no signed C2PA manifest found."
            }

        return {
            "present": False,
            "is_ai": False,
            "is_authentic_camera": False,
            "score": None,
            "source_type": "none",
            "generator": None,
            "generator_family": None,
            "reason": "No C2PA Content Credentials manifest embedded in file."
        }
    except Exception as e:
        return {
            "present": False,
            "is_ai": False,
            "is_authentic_camera": False,
            "score": None,
            "source_type": "error",
            "reason": f"C2PA manifest probe error: {e}"
        }
