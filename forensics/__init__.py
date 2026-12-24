"""
RINSE Maximum-Accuracy AI Image & Video Detection Engine.
Forensic ensemble:
- Layer 1: SynthID Watermark Probe
- Layer 2: C2PA Content Credentials Manifest Probe
- Layer 3: Frequency-Domain Spectral & Wavelet Forensics
- Layer 4: Semantic Neural & ViT Patch Heatmap Classifier
- Layer 5: Spatio-Temporal Coherence Video Analyzer
- Layer 6: PwTF-DVD Pixel-wise Temporal Frequency Analyzer (ICCV 2025)
- Layer 7: Dataset-trained image classifier (brainrot / AI-vs-real corpora)

The individual layer analyzers are public. The final score-fusion engine
(`fuse_ensemble_verdict`) is intentionally NOT part of this repository; it is
loaded only when a private scoring module is present (the hosted deployment
injects it at build time, and local owners can point RINSE_SCORING_ENGINE at
their private copy). Without it every layer still runs and reports its own
rating, but no final score/tier is computed.
"""

import importlib.util
import os
import sys

from .synthid import probe_synthid_watermark
from .c2pa import probe_c2pa_manifest
from .ai_metadata import probe_ai_metadata
from .frequency import analyze_frequency_domain
from .neural import analyze_neural_and_heatmap
from .temporal import analyze_video_temporal_coherence
from .pwtf import analyze_pixel_temporal_frequency
from .learned_image import analyze_learned_image
from .camera_physics import analyze_camera_physics
from .embedding_consistency import analyze_embedding_consistency


def _load_scoring_engine():
    """Return fuse_ensemble_verdict, or None when the private engine is absent.

    Resolution order:
      1. `forensics.voter` inside this package — how the hosted Space gets the
         engine (the build script copies the private file into the package).
      2. `RINSE_SCORING_ENGINE` env var — explicit path to a private copy.
      3. `private/forensics/voter.py` in the repo root — owner local setup.
         That directory is gitignored and never shipped in a public clone.
    """
    try:
        from .voter import fuse_ensemble_verdict as _fuse
        return _fuse
    except Exception:
        pass

    path = os.environ.get("RINSE_SCORING_ENGINE", "")
    if not path:
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        path = os.path.join(repo_root, "private", "forensics", "voter.py")
    if path and os.path.isfile(path):
        try:
            spec = importlib.util.spec_from_file_location("forensics.voter", path)
            module = importlib.util.module_from_spec(spec)
            sys.modules.setdefault("forensics.voter", module)
            spec.loader.exec_module(module)
            return getattr(module, "fuse_ensemble_verdict", None)
        except Exception:
            return None
    return None


fuse_ensemble_verdict = _load_scoring_engine()
SCORING_ENGINE_AVAILABLE = callable(fuse_ensemble_verdict)

__all__ = [
    "probe_synthid_watermark",
    "probe_c2pa_manifest",
    "probe_ai_metadata",
    "analyze_frequency_domain",
    "analyze_neural_and_heatmap",
    "analyze_video_temporal_coherence",
    "analyze_pixel_temporal_frequency",
    "analyze_learned_image",
    "analyze_camera_physics",
    "analyze_embedding_consistency",
    "fuse_ensemble_verdict",
    "SCORING_ENGINE_AVAILABLE",
]
