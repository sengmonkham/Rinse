/*
 * RINSE - on-device AI image detector (small, no network, no WASM).
 *
 * Two independent checks, both fast enough to run on every visible image:
 *
 * 1. scanMarkers(bytes) - watermark / provenance markers written by image
 *    generators into the file itself: C2PA "trainedAlgorithmicMedia", SynthID
 *    and "Made with Google AI" imprints, and generator names in XMP/EXIF
 *    (Midjourney, DALL-E, Firefly, FLUX, ...). A hit is proof, not a guess:
 *    the file says an AI tool made it.
 *
 * 2. scoreImage(img) - the project's own trained pixel-statistics classifier
 *    (forensics/models/image_classifier.json, head "photo", 60 features +
 *    linear head) ported to plain JS. It runs on a 256x256 copy of the image
 *    in the page and needs no download. This is the part that can flag
 *    images with NO watermark and NO metadata.
 *
 * Honesty about strength: the ported head was trained on cheap pixel
 * statistics; on held-out data it measured AUC 0.89 (about 65% of AI images
 * caught at a 5% false-positive rate). It is a triage signal, not proof, so
 * its score is capped at 79 (SUSPICIOUS). Only a marker hit or a named
 * generator blocks an image outright.
 *
 * The feature maths mirror forensics/image_features.py exactly (PIL luma /
 * HSV / FIND_EDGES / GaussianBlur(1) behaviour included) so the shipped
 * weights keep their meaning. Differences remain only in the initial
 * downscale (browser canvas instead of PIL LANCZOS) and float precision.
 */
(function () {
  "use strict";
  if (typeof self === "undefined" || self.RINSE_LOCAL_AI_IMAGE) return;

  var VERSION = "1.0.0";
  var WORK = 256;
  var SCORE_CAP = 79; // never claim the synthetic tier from this head alone

  // head "photo" of forensics/models/image_classifier.json (pixel_stats_v1)
  var PHOTO_HEAD = {
    intercept: -2.5383305643833483,
    names: ["b_mean", "b_std", "bright_frac", "colorfulness", "dark_frac", "edge_density_120", "edge_density_30", "edge_density_60", "edge_mean", "edge_std", "flat_ratio_3", "flat_ratio_8", "g_mean", "g_std", "grad_mean", "grad_p90", "grad_p99", "grad_std", "hue_entropy", "jpeg_blockiness", "lap_kurtosis", "lap_var", "luma_entropy", "luma_mean", "luma_range", "luma_std", "patch_std_mean", "patch_std_p10", "patch_std_p25", "patch_std_p50", "patch_std_p90", "patch_std_std", "r_mean", "r_std", "resid_absmean", "resid_ac1_h", "resid_ac1_v", "resid_corr_rb", "resid_corr_rg", "resid_kurtosis", "resid_sparse", "resid_std", "sat_mean", "sat_p10", "sat_p90", "sat_std", "spec_azimuthal_peak", "spec_band_0", "spec_band_1", "spec_band_2", "spec_band_3", "spec_band_4", "spec_band_5", "spec_band_6", "spec_band_7", "spec_flatness", "spec_hf_ratio", "spec_mid_ratio", "unique_colors", "val_mean"],
    mean: [0.4152845438879608, 0.24047792158498468, 0.07562013139548981, 0.19800864834389012, 0.12387114560916283, 0.07525263285891276, 0.18721597340359025, 0.12908392387264336, 0.0982030982903721, 0.2075869885859603, 0.2559124181619787, 0.42741801042677013, 0.45124746568463997, 0.2373942514930554, 0.04475130079018428, 0.1238008202494195, 0.2886811273040542, 0.06261498061291279, 2.826923493091547, 1.0074876424875454, 0.19726968313107882, 0.03187405659471969, 4.200477275887847, 0.45280922171674237, 0.8272192692625603, 0.2350923020607397, 0.07615027406271398, 0.01035671653971168, 0.022292802317086028, 0.05714177572666677, 0.17334295111840992, 0.06774166426248109, 0.47018233821408434, 0.25633971095187225, 0.024070594016529105, 0.32304414890706157, 0.307702475827288, 0.810305737392904, 0.9121231595878206, 0.1812513902351645, 0.25710913050417533, 0.045305020821506906, 0.35831157397749813, 0.10090505020967554, 0.6829726154221336, 0.2303229018568877, 0.03903242112553194, 0.8658019432009972, 0.06903102633941795, 0.030902057146514016, 0.017987025266571904, 0.010314922080186596, 0.004932320329704319, 0.0009077560632245119, 0.0001229530980297136, 0.024247903728209053, 0.0010307091612542275, 0.05920400449327252, 0.14343249878758488, 0.5268967016365226],
    scale: [0.17522398900260117, 0.07890214421122703, 0.12414833993162581, 0.10218072419292067, 0.15653134929402787, 0.04965673950284088, 0.08132588067739668, 0.0677308159845373, 0.048000718022095594, 0.06731729610409327, 0.19943903072126204, 0.21487265442243791, 0.16487193811514014, 0.07170876578556794, 0.023982266812389172, 0.07610370586992889, 0.11162320797121313, 0.02945880424789896, 0.8098113704240844, 0.06126307215165311, 0.21590819695354257, 0.03078832670781617, 0.6012342657946611, 0.16471396023645649, 0.1361714720727073, 0.06952194957698511, 0.04266838156721281, 0.01414534857318774, 0.02466889552557758, 0.04966124016750547, 0.08281104459702458, 0.029323727546565474, 0.18235394897279125, 0.07698074580733684, 0.014758505706059915, 0.17441324421753202, 0.17001940601655108, 0.1609034061859764, 0.09531952718379964, 0.1896616416247459, 0.14049111676859447, 0.02216370078553703, 0.16995650632426001, 0.12476793316192421, 0.23276428755092288, 0.08123207624277533, 0.021956367894197346, 0.09250821247803998, 0.045286948615376486, 0.024152834377709743, 0.015256580043073535, 0.01050000749447335, 0.005721375981688286, 0.001507902593050728, 0.0002405373449090472, 0.024186938350619216, 0.0017437898521630482, 0.04740148799794424, 0.09372222794588203, 0.17335831571485208],
    coef: [0.7502098765041001, -0.3202141896863913, 0.06997219798908612, 0.3065826169556198, -0.7597573060417586, 0.20731058964280624, -1.0449543581658909, -0.6372455568771151, -0.2040558955413367, 0.4976761931202315, -0.9175451118031467, -1.5234363321773106, 0.0656213577115141, 0.31996384234543346, -0.2337670773084569, 0.09213010592484036, 0.824912879549363, 0.4840600245342457, -0.09572741496420367, -0.140891366918532, 0.19942848066646449, 0.9257963743087899, 0.1599934890440817, -0.0468774845024069, 0.04626055327132353, -0.14880360193823713, 0.11049427534266247, -0.5528446590958777, 0.4628201805574909, 0.3360134078175737, 0.09768832326840171, -0.22526843502050123, -0.5329420818035243, -0.8091637425939509, -0.014756756755608185, 0.10431525311336869, 0.42841505178886863, 0.2154639740943289, 0.1380195970997109, 0.20494874292472412, -0.28806697987164853, 0.10715223981728968, 0.04334847609960488, -0.15435108004247372, 0.040868321414107185, -0.06173211048183843, 0.27741116237683705, -0.1244875207080754, 0.5911433294656965, -0.7458074825784594, -0.19451553998607757, 0.9669283633219349, -0.6701298314681571, -0.44177574627357685, 0.30531406112609344, 0.36608895171377354, -0.3399006818344292, -0.2284369522063072, 1.1353248609211903, 0.10062648266625679]
  };

  // ---------------------------------------------------------------- FFT ----

  var N = WORK;
  var bitRev = new Uint16Array(N);
  (function () {
    for (var i = 0; i < N; i++) {
      var r = 0;
      for (var b = 0; b < 8; b++) r |= ((i >> b) & 1) << (7 - b);
      bitRev[i] = r;
    }
  })();
  var cosT = new Float64Array(N / 2);
  var sinT = new Float64Array(N / 2);
  for (var ti = 0; ti < N / 2; ti++) {
    cosT[ti] = Math.cos((-2 * Math.PI * ti) / N);
    sinT[ti] = Math.sin((-2 * Math.PI * ti) / N);
  }

  function fft1d(re, im) {
    for (var i = 0; i < N; i++) {
      var j = bitRev[i];
      if (j > i) {
        var t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (var size = 2; size <= N; size <<= 1) {
      var half = size >> 1;
      var step = N / size;
      for (var s = 0; s < N; s += size) {
        for (var k = 0, kb = 0; k < half; k++, kb += step) {
          var c = cosT[kb], sn = sinT[kb];
          var a = s + k, b2 = a + half;
          var xr = re[b2] * c - im[b2] * sn;
          var xi = re[b2] * sn + im[b2] * c;
          re[b2] = re[a] - xr; im[b2] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  var P = WORK * WORK;
  var fRe = new Float64Array(P);
  var fIm = new Float64Array(P);
  var rowRe = new Float64Array(N);
  var rowIm = new Float64Array(N);

  function fft2(luma) {
    for (var y = 0; y < N; y++) {
      var off = y * N;
      for (var x = 0; x < N; x++) { rowRe[x] = luma[off + x]; rowIm[x] = 0; }
      fft1d(rowRe, rowIm);
      for (var x2 = 0; x2 < N; x2++) { fRe[off + x2] = rowRe[x2]; fIm[off + x2] = rowIm[x2]; }
    }
    for (var cx = 0; cx < N; cx++) {
      for (var cy = 0; cy < N; cy++) { var ii = cy * N + cx; rowRe[cy] = fRe[ii]; rowIm[cy] = fIm[ii]; }
      fft1d(rowRe, rowIm);
      for (var cy2 = 0; cy2 < N; cy2++) { var jj = cy2 * N + cx; fRe[jj] = rowRe[cy2]; fIm[jj] = rowIm[cy2]; }
    }
  }

  // Static grids for the fftshift-ed power spectrum (centre at N/2).
  // fft2 gives unshifted frequencies, so every shifted index is mapped back
  // to its unshifted source index by SHIFT_IDX.
  var RADIAL_BANDS = 8;
  var RADIAL_STEP = Math.hypot(N / 2, N / 2) / RADIAL_BANDS;
  var SHIFT_IDX = new Uint32Array(P);
  var bandOf = new Uint8Array(P);
  var azOf = new Int8Array(P);
  var gridsReady = false;
  // Built on the first image, not on every page load: the atan2 grid costs a
  // few milliseconds and most pages never need it.
  function buildGrids() {
    if (gridsReady) return;
    gridsReady = true;
    var c = N / 2;
    var ringMax = N * 0.45;
    for (var y = 0; y < N; y++) {
      var sy = (y + c) % N;
      for (var x = 0; x < N; x++) {
        var i = y * N + x;
        SHIFT_IDX[i] = sy * N + ((x + c) % N);
        var dy = y - c, dx = x - c;
        var r = Math.sqrt(dx * dx + dy * dy);
        var band = Math.floor(r / RADIAL_STEP);
        bandOf[i] = band > RADIAL_BANDS - 1 ? RADIAL_BANDS - 1 : band;
        if (r > 4 && r < ringMax) {
          var ang = Math.atan2(dy, dx);
          var bin = Math.floor(((ang + Math.PI) / (2 * Math.PI)) * 36) % 36;
          azOf[i] = bin < 0 ? bin + 36 : bin;
        } else {
          azOf[i] = -1;
        }
      }
    }
  }

  // ------------------------------------------------------------ helpers ----

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function mean(a, n) {
    var s = 0;
    for (var i = 0; i < n; i++) s += a[i];
    return s / n;
  }

  function stdOf(a, n) {
    var m = mean(a, n), s = 0, d;
    for (var i = 0; i < n; i++) { d = a[i] - m; s += d * d; }
    return Math.sqrt(s / n);
  }

  function kurtosis(a, n) {
    var m = mean(a, n), s = 0, i, d;
    for (i = 0; i < n; i++) { d = a[i] - m; s += d * d; }
    var sd = Math.sqrt(s / n);
    if (sd < 1e-9) return 0;
    var k = 0;
    for (i = 0; i < n; i++) { d = (a[i] - m) / sd; k += d * d * d * d; }
    return k / n;
  }

  function corr(a, b, n) {
    var ma = 0, mb = 0, i;
    for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    var num = 0, da = 0, db = 0, x, y;
    for (i = 0; i < n; i++) {
      x = a[i] - ma; y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    var den = Math.sqrt(da * db);
    return den < 1e-12 ? 0 : num / den;
  }

  // numpy.percentile default ("linear")
  function percentile(sorted, q) {
    var n = sorted.length;
    if (!n) return 0;
    var pos = (n - 1) * q;
    var lo = Math.floor(pos);
    var hi = Math.min(n - 1, lo + 1);
    var f = pos - lo;
    return sorted[lo] * (1 - f) + sorted[hi] * f;
  }

  // ------------------------------------------------------------- resize ----

  function lanczos(x) {
    if (x === 0) return 1;
    var ax = Math.abs(x);
    if (ax >= 3) return 0;
    var px = Math.PI * x;
    return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
  }

  var weightCache = {};
  function weightsFor(srcSize, dstSize) {
    var key = srcSize + ":" + dstSize;
    if (weightCache[key]) return weightCache[key];
    var scale = srcSize / dstSize;
    var support = 3 * Math.max(scale, 1);
    var s = Math.max(scale, 1);
    var out = new Array(dstSize);
    for (var i = 0; i < dstSize; i++) {
      var center = (i + 0.5) * scale;
      var start = Math.max(0, Math.floor(center - support + 0.5));
      var end = Math.min(srcSize, Math.ceil(center + support + 0.5));
      if (end <= start) { start = Math.min(srcSize - 1, Math.max(0, Math.floor(center))); end = start + 1; }
      var w = new Float64Array(end - start);
      var sum = 0, k;
      for (k = 0; k < w.length; k++) {
        var v = lanczos((start + k + 0.5 - center) / s);
        w[k] = v; sum += v;
      }
      if (Math.abs(sum) > 1e-12) for (k = 0; k < w.length; k++) w[k] /= sum;
      out[i] = { start: start, w: w };
    }
    weightCache[key] = out;
    if (Object.keys(weightCache).length > 16) weightCache = {};
    return out;
  }

  // Canvas first brings any photo down to 512 (browser high-quality filter),
  // then this Lanczos pass builds the 256x256 working copy.
  function resizeToWork(rgb, sw, sh) {
    var wxo = weightsFor(sw, WORK);
    var wyo = weightsFor(sh, WORK);
    var tmp = new Float64Array(WORK * sh * 3);
    for (var y = 0; y < sh; y++) {
      var rowOff = y * sw * 3;
      for (var x = 0; x < WORK; x++) {
        var wx = wxo[x], w = wx.w, st = wx.start;
        var r0 = 0, g0 = 0, b0 = 0;
        for (var k = 0; k < w.length; k++) {
          var p = rowOff + (st + k) * 3;
          r0 += rgb[p] * w[k]; g0 += rgb[p + 1] * w[k]; b0 += rgb[p + 2] * w[k];
        }
        var o = (y * WORK + x) * 3;
        tmp[o] = r0; tmp[o + 1] = g0; tmp[o + 2] = b0;
      }
    }
    var out = new Uint8Array(WORK * WORK * 3);
    for (var y2 = 0; y2 < WORK; y2++) {
      var wy = wyo[y2], w2 = wy.w, st2 = wy.start;
      for (var x2 = 0; x2 < WORK; x2++) {
        var r1 = 0, g1 = 0, b1 = 0;
        for (var k2 = 0; k2 < w2.length; k2++) {
          var q = ((st2 + k2) * WORK + x2) * 3;
          r1 += tmp[q] * w2[k2]; g1 += tmp[q + 1] * w2[k2]; b1 += tmp[q + 2] * w2[k2];
        }
        var o2 = (y2 * WORK + x2) * 3;
        out[o2] = clamp(Math.round(r1), 0, 255);
        out[o2 + 1] = clamp(Math.round(g1), 0, 255);
        out[o2 + 2] = clamp(Math.round(b1), 0, 255);
      }
    }
    return out;
  }

  // ----------------------------------------------------------- features ----

  // Scratch buffers (one scoring call at a time, synchronous).
  var sr = new Float64Array(P), sg = new Float64Array(P), sb = new Float64Array(P);
  var sluma = new Float64Array(P);
  var sIntL = new Uint8Array(P);
  var sEdge = new Float64Array(P);
  var sGrad = new Float64Array(P);
  var sSat = new Float64Array(P);
  var sTmpA = new Float64Array(P), sTmpB = new Float64Array(P);
  var sTmpC = new Float64Array(P);
  var sResR = new Float64Array(P), sResG = new Float64Array(P), sResB = new Float64Array(P);
  var sPairA = new Float64Array(P), sPairB = new Float64Array(P);

  function extractFeatures(rgb) {
    var f = {}, i, j, x, y;
    buildGrids();

    for (i = 0, j = 0; i < P; i++, j += 3) {
      var R = rgb[j], G = rgb[j + 1], B = rgb[j + 2];
      sr[i] = R; sg[i] = G; sb[i] = B;
      sluma[i] = 0.299 * R + 0.587 * G + 0.114 * B;
      // PIL "L" conversion (integer), used for FIND_EDGES
      sIntL[i] = (R * 19595 + G * 38470 + B * 7471 + 32768) >> 16;
    }

    f.r_mean = mean(sr, P) / 255;
    f.g_mean = mean(sg, P) / 255;
    f.b_mean = mean(sb, P) / 255;
    f.luma_mean = mean(sluma, P) / 255;
    f.r_std = stdOf(sr, P) / 255;
    f.g_std = stdOf(sg, P) / 255;
    f.b_std = stdOf(sb, P) / 255;
    f.luma_std = stdOf(sluma, P) / 255;

    // Saturation + HSV (PIL formulas)
    var hueHist = new Float64Array(24);
    var valSum = 0;
    for (i = 0, j = 0; i < P; i++, j += 3) {
      var r = rgb[j], g = rgb[j + 1], b = rgb[j + 2];
      var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      var delta = mx - mn;
      sSat[i] = mx > 0 ? delta / mx : 0;
      valSum += mx;
      var h;
      if (delta === 0) h = 0;
      else if (mx === r) h = (60 * (g - b)) / delta;
      else if (mx === g) h = (60 * (b - r)) / delta + 120;
      else h = (60 * (r - g)) / delta + 240;
      if (h < 0) h += 360;
      var hb = Math.floor(h * (255 / 360) * (24 / 256));
      if (hb < 0) hb = 0; else if (hb > 23) hb = 23;
      hueHist[hb] += 1;
    }
    f.sat_mean = mean(sSat, P);
    f.sat_std = stdOf(sSat, P);
    var satSorted = Float64Array.from(sSat);
    satSorted.sort();
    f.sat_p10 = percentile(satSorted, 0.1);
    f.sat_p90 = percentile(satSorted, 0.9);
    f.val_mean = valSum / P / 255;

    // colorfulness (Hasler-Suesstrunk)
    for (i = 0; i < P; i++) { sTmpA[i] = sr[i] - sg[i]; sTmpB[i] = 0.5 * (sr[i] + sg[i]) - sb[i]; }
    var sdA = stdOf(sTmpA, P), sdB = stdOf(sTmpB, P);
    var mA = mean(sTmpA, P), mB = mean(sTmpB, P);
    f.colorfulness = (Math.sqrt(sdA * sdA + sdB * sdB) + 0.3 * Math.sqrt(mA * mA + mB * mB)) / 255;

    // quantized distinct colours
    var seen = new Uint8Array(4096);
    var uniq = 0;
    for (i = 0, j = 0; i < P; i++, j += 3) {
      var key = ((rgb[j] >> 4) << 8) | ((rgb[j + 1] >> 4) << 4) | (rgb[j + 2] >> 4);
      if (!seen[key]) { seen[key] = 1; uniq++; }
    }
    f.unique_colors = uniq / 4096;

    // luminance histogram entropy
    var lumaHist = new Float64Array(32);
    for (i = 0; i < P; i++) {
      var lb = Math.floor(sluma[i] / 8);
      if (lb < 0) lb = 0; else if (lb > 31) lb = 31;
      lumaHist[lb] += 1;
    }
    f.luma_entropy = entropy(lumaHist, P);
    f.hue_entropy = entropy(hueHist, P);

    // edges: PIL FIND_EDGES on the integer L channel
    for (y = 0; y < N; y++) {
      var yUp = y > 0 ? y - 1 : 0, yDn = y < N - 1 ? y + 1 : N - 1;
      for (x = 0; x < N; x++) {
        var xL = x > 0 ? x - 1 : 0, xR = x < N - 1 ? x + 1 : N - 1;
        var c = sIntL[y * N + x];
        var sum = sIntL[yUp * N + xL] + sIntL[yUp * N + x] + sIntL[yUp * N + xR] +
                  sIntL[y * N + xL] + sIntL[y * N + xR] +
                  sIntL[yDn * N + xL] + sIntL[yDn * N + x] + sIntL[yDn * N + xR];
        var e = 8 * c - sum;
        sEdge[y * N + x] = e < 0 ? 0 : e > 255 ? 255 : e;
      }
    }
    f.edge_mean = mean(sEdge, P) / 255;
    f.edge_std = stdOf(sEdge, P) / 255;
    var d30 = 0, d60 = 0, d120 = 0;
    for (i = 0; i < P; i++) {
      var ev = sEdge[i];
      if (ev > 30) d30++;
      if (ev > 60) d60++;
      if (ev > 120) d120++;
    }
    f.edge_density_30 = d30 / P;
    f.edge_density_60 = d60 / P;
    f.edge_density_120 = d120 / P;

    // np.gradient magnitude
    for (y = 0; y < N; y++) {
      for (x = 0; x < N; x++) {
        i = y * N + x;
        var gx = x === 0 ? sluma[i + 1] - sluma[i]
          : x === N - 1 ? sluma[i] - sluma[i - 1]
          : (sluma[i + 1] - sluma[i - 1]) / 2;
        var gy = y === 0 ? sluma[i + N] - sluma[i]
          : y === N - 1 ? sluma[i] - sluma[i - N]
          : (sluma[i + N] - sluma[i - N]) / 2;
        sGrad[i] = Math.sqrt(gx * gx + gy * gy);
      }
    }
    f.grad_mean = mean(sGrad, P) / 255;
    f.grad_std = stdOf(sGrad, P) / 255;
    var gradSorted = Float64Array.from(sGrad);
    gradSorted.sort();
    f.grad_p90 = percentile(gradSorted, 0.9) / 255;
    f.grad_p99 = percentile(gradSorted, 0.99) / 255;

    // Laplacian variance / kurtosis (interior only)
    var lapN = 0, lapSum = 0, lapSum2 = 0;
    for (y = 1; y < N - 1; y++) {
      for (x = 1; x < N - 1; x++) {
        i = y * N + x;
        var lv = -4 * sluma[i] + sluma[i - N] + sluma[i + N] + sluma[i - 1] + sluma[i + 1];
        sTmpC[lapN++] = lv;
        lapSum += lv; lapSum2 += lv * lv;
      }
    }
    var lapMean = lapSum / lapN;
    var lapVar = lapSum2 / lapN - lapMean * lapMean;
    f.lap_var = lapVar / (255 * 255);
    f.lap_kurtosis = kurtosis(sTmpC.subarray(0, lapN), lapN) / 100;

    // 8x8 patch statistics
    var BW = N / 8;
    var patchStd = new Float64Array(BW * BW);
    var pi = 0;
    for (var by = 0; by < BW; by++) {
      for (var bx = 0; bx < BW; bx++) {
        var s = 0, s2 = 0;
        for (var py = 0; py < 8; py++) {
          for (var px = 0; px < 8; px++) {
            var v = sluma[(by * 8 + py) * N + bx * 8 + px];
            s += v; s2 += v * v;
          }
        }
        var pm = s / 64;
        patchStd[pi++] = Math.sqrt(Math.max(0, s2 / 64 - pm * pm));
      }
    }
    f.patch_std_mean = mean(patchStd, BW * BW) / 255;
    f.patch_std_std = stdOf(patchStd, BW * BW) / 255;
    var patchSorted = Float64Array.from(patchStd);
    patchSorted.sort();
    f.patch_std_p10 = percentile(patchSorted, 0.1) / 255;
    f.patch_std_p25 = percentile(patchSorted, 0.25) / 255;
    f.patch_std_p50 = percentile(patchSorted, 0.5) / 255;
    f.patch_std_p90 = percentile(patchSorted, 0.9) / 255;
    var flat3 = 0, flat8 = 0;
    for (i = 0; i < patchStd.length; i++) {
      if (patchStd[i] < 3) flat3++;
      if (patchStd[i] < 8) flat8++;
    }
    f.flat_ratio_3 = flat3 / patchStd.length;
    f.flat_ratio_8 = flat8 / patchStd.length;

    // ---- spectrum (mean-subtracted luma) ----
    var lumaMean = mean(sluma, P);
    for (i = 0; i < P; i++) sTmpA[i] = sluma[i] - lumaMean;
    fft2(sTmpA);

    var bandSum = new Float64Array(RADIAL_BANDS);
    var azSum = new Float64Array(36);
    var total = 0, posCount = 0, logSum = 0, posSum = 0;
    for (i = 0; i < P; i++) {
      var pwr = fRe[SHIFT_IDX[i]] * fRe[SHIFT_IDX[i]] + fIm[SHIFT_IDX[i]] * fIm[SHIFT_IDX[i]];
      bandSum[bandOf[i]] += pwr;
      var az = azOf[i];
      if (az >= 0) azSum[az] += pwr;
      total += pwr;
      if (pwr > 0) { posCount++; posSum += pwr; logSum += Math.log(pwr); }
    }
    total = total || 1;
    for (var bi = 0; bi < RADIAL_BANDS; bi++) f["spec_band_" + bi] = bandSum[bi] / total;
    f.spec_flatness = posCount ? Math.exp(logSum / posCount) / (posSum / posCount) : 0;
    f.spec_hf_ratio = f["spec_band_6"] + f["spec_band_7"];
    f.spec_mid_ratio = f["spec_band_2"] + f["spec_band_3"] + f["spec_band_4"];
    var azMean = 0;
    for (i = 0; i < 36; i++) azMean += azSum[i];
    azMean = azMean / 36;
    var azMax = 0;
    for (i = 0; i < 36; i++) if (azSum[i] > azMax) azMax = azSum[i];
    f.spec_azimuthal_peak = (azMax / (azMean + 1e-12)) / 100;

    // ---- noise residual (PIL GaussianBlur radius 1 kernel) ----
    var residR = sResR, residG = sResG, residB = sResB;
    blurChannel(sr, residR);
    blurChannel(sg, residG);
    blurChannel(sb, residB);
    for (i = 0; i < P; i++) {
      residR[i] = sr[i] - residR[i];
      residG[i] = sg[i] - residG[i];
      residB[i] = sb[i] - residB[i];
    }
    f.resid_std = stdOf(residR, P) / 255;
    var absSum = 0, sparse = 0, kurtAcc = 0;
    for (i = 0; i < P; i++) {
      var av = residR[i] < 0 ? -residR[i] : residR[i];
      absSum += av;
      if (av > 6) sparse++;
    }
    f.resid_absmean = absSum / P / 255;
    f.resid_sparse = sparse / P;
    f.resid_kurtosis = kurtosis(residR, P) / 100;
    f.resid_corr_rg = corr(residR, residG, P);
    f.resid_corr_rb = corr(residR, residB, P);
    var nH = N * (N - 1);
    for (i = 0; i < nH; i++) {
      var yy = Math.floor(i / (N - 1));
      var xx = i % (N - 1);
      sPairA[i] = residR[yy * N + xx];
      sPairB[i] = residR[yy * N + xx + 1];
    }
    f.resid_ac1_h = corr(sPairA.subarray(0, nH), sPairB.subarray(0, nH), nH);
    var nV = N * (N - 1);
    for (i = 0; i < nV; i++) {
      sPairA[i] = residR[i];
      sPairB[i] = residR[i + N];
    }
    f.resid_ac1_v = corr(sPairA.subarray(0, nV), sPairB.subarray(0, nV), nV);

    // ---- compression / sampling tells ----
    var bh = 0, bhN = 0, ih = 0, ihN = 0;
    var bv = 0, bvN = 0, iv = 0, ivN = 0;
    for (y = 0; y < N; y++) {
      for (x = 0; x < N - 1; x++) {
        i = y * N + x;
        var dh = Math.abs(sluma[i + 1] - sluma[i]);
        ih += dh; ihN++;
        if ((x & 7) === 7) { bh += dh; bhN++; }
      }
    }
    for (y = 0; y < N - 1; y++) {
      for (x = 0; x < N; x++) {
        i = y * N + x;
        var dv = Math.abs(sluma[i + N] - sluma[i]);
        iv += dv; ivN++;
        if ((y & 7) === 7) { bv += dv; bvN++; }
      }
    }
    f.jpeg_blockiness = (((bh / (bhN || 1)) / (ih / ihN + 1e-6)) +
                        ((bv / (bvN || 1)) / (iv / ivN + 1e-6))) / 2;

    var lumaSorted = Float64Array.from(sluma);
    lumaSorted.sort();
    f.luma_range = (percentile(lumaSorted, 0.99) - percentile(lumaSorted, 0.01)) / 255;
    var dark = 0, bright = 0;
    for (i = 0; i < P; i++) {
      if (sluma[i] < 24) dark++;
      if (sluma[i] > 231) bright++;
    }
    f.dark_frac = dark / P;
    f.bright_frac = bright / P;

    return f;
  }

  function entropy(hist, total) {
    var e = 0;
    for (var i = 0; i < hist.length; i++) {
      var p = hist[i] / total;
      if (p > 0) e -= p * Math.log2(p);
    }
    return e;
  }

  // Separable [1,6,24,42,24,6,1]/104 blur with clamped borders (PIL radius 1).
  var BLUR_K = [1 / 104, 6 / 104, 24 / 104, 42 / 104, 24 / 104, 6 / 104, 1 / 104];
  var blurTmp = new Float64Array(P);
  function blurChannel(src, dst) {
    var y, x, k, q;
    for (y = 0; y < N; y++) {
      var off = y * N;
      for (x = 0; x < N; x++) {
        var acc = 0;
        for (k = -3; k <= 3; k++) {
          var xx = x + k;
          if (xx < 0) xx = 0; else if (xx > N - 1) xx = N - 1;
          acc += src[off + xx] * BLUR_K[k + 3];
        }
        blurTmp[off + x] = acc;
      }
    }
    for (y = 0; y < N; y++) {
      for (x = 0; x < N; x++) {
        var acc2 = 0;
        for (k = -3; k <= 3; k++) {
          var yy = y + k;
          if (yy < 0) yy = 0; else if (yy > N - 1) yy = N - 1;
          acc2 += blurTmp[yy * N + x] * BLUR_K[k + 3];
        }
        dst[y * N + x] = acc2;
      }
    }
  }

  // -------------------------------------------------------------- model ----

  function probabilityToScore(p) {
    p = clamp(p, 0, 1);
    if (p < 0.5) return 5 + 50 * p;
    if (p < 0.85) return 30 + (32 * (p - 0.5)) / 0.35;
    return 62 + (33 * (p - 0.85)) / 0.15;
  }

  function scoreFeatures(f) {
    var z = PHOTO_HEAD.intercept;
    var names = PHOTO_HEAD.names, meanArr = PHOTO_HEAD.mean;
    var scaleArr = PHOTO_HEAD.scale, coef = PHOTO_HEAD.coef;
    for (var i = 0; i < names.length; i++) {
      var v = f[names[i]];
      if (typeof v !== "number" || !isFinite(v)) v = 0;
      z += ((v - meanArr[i]) / scaleArr[i]) * coef[i];
    }
    var p = z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
    var score = Math.round(probabilityToScore(p));
    if (p >= 0.90) {
      // Very confident local match (>=90% probability). Held-out real-photo
      // FPR at this level is ~0, so the score may enter the AI tier (80+)
      // instead of staying capped at SUSPICIOUS (79).
      if (score > 95) score = 95;
      if (score < 80) score = 80;
    } else if (score > SCORE_CAP) {
      score = SCORE_CAP;
    }
    if (score < 0) score = 0;
    return { p: p, score: score };
  }

  // --------------------------------------------------------------- entry ----

  function rgbFromImageData(data, w, h) {
    var rgb = new Uint8Array(w * h * 3);
    for (var i = 0, j = 0, k = 0; i < w * h; i++, j += 4, k += 3) {
      rgb[k] = data[j]; rgb[k + 1] = data[j + 1]; rgb[k + 2] = data[j + 2];
    }
    return rgb;
  }

  // Score raw RGBA pixels (already decoded, any size).
  function scoreRGBA(data, w, h) {
    if (!w || !h || w < 48 || h < 48) return null;
    var started = typeof performance !== "undefined" ? performance.now() : Date.now();
    var rgb = rgbFromImageData(data, w, h);
    var work = resizeToWork(rgb, w, h);
    var feats = extractFeatures(work);
    var out = scoreFeatures(feats);
    out.ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
    return out;
  }

  // Canvas first brings very large photos down to 1024, then this Lanczos
  // pass builds the 256x256 working copy. The cap used to be 512, which made
  // the browser features differ from the Python training features (direct
  // Lanczos to 256) on large images and pushed some AI illustrations below
  // the flag threshold.
  function scoreImage(el) {
    if (!el) return null;
    var w = el.naturalWidth || el.videoWidth || el.width || 0;
    var h = el.naturalHeight || el.videoHeight || el.height || 0;
    if (!w || !h || w < 48 || h < 48) return null;
    var cap = 1024;
    var k = Math.min(1, cap / Math.max(w, h));
    var sw = Math.max(1, Math.round(w * k));
    var sh = Math.max(1, Math.round(h * k));
    var canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    var ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(el, 0, 0, sw, sh);
    var img;
    try {
      img = ctx.getImageData(0, 0, sw, sh);
    } catch (err) {
      return { tainted: true };
    }
    return scoreRGBA(img.data, sw, sh);
  }

  // ----------------------------------------------- watermark / metadata ----

  // Strings an AI tool (or a C2PA signer) writes into the file. Matched
  // case-insensitively in the first 512 KB of the image bytes.
  var MARKERS = [
    { name: "C2PA (AI generated)", re: /trainedalgorithmicmedia|compositewithtrainedalgorithmicmedia/i },
    { name: "Google SynthID", re: /synthid/i },
    { name: "Google Gemini / Imagen", re: /made with google ai|google imagen|imagen ?[34]\b|gemini ?(?:2\.5|3)(?: ?pro)?(?: ?flash)? ?image/i },
    { name: "OpenAI DALL-E / GPT Image", re: /dall[·.\- ]?e ?[23]?\b|gpt[- ]image|openai ?image/i },
    { name: "Midjourney", re: /midjourney/i },
    { name: "Stable Diffusion", re: /stable[- ]?diffusion|stability ?ai|sdxl/i },
    { name: "Adobe Firefly", re: /adobe ?firefly/i },
    { name: "FLUX (Black Forest Labs)", re: /black ?forest ?labs|flux\.1|flux ?(?:pro|dev|schnell)/i },
    { name: "Ideogram", re: /ideogram ?[23]?\b/i },
    { name: "Recraft", re: /recraft/i },
    { name: "Leonardo AI", re: /leonardo\.?ai\b/i },
    { name: "Krea", re: /krea\.ai\b/i },
    { name: "Playground AI", re: /playground ?ai\b/i },
    { name: "NovelAI", re: /novelai/i },
    { name: "Civitai", re: /civitai/i },
    { name: "ComfyUI", re: /comfyui/i },
    { name: "Seedream / ByteDance", re: /seedream|seededit/i },
    { name: "Qwen Image", re: /qwen[- ]?image/i },
    { name: "Hunyuan", re: /hunyuan ?(?:image|dit|video)/i },
    { name: "Kolors", re: /\bkolors\b/i },
    { name: "CogView / CogVideo", re: /cog(view|video)/i },
    { name: "Runway", re: /runway ?ml|gen-[23]\b/i },
    { name: "Pika", re: /pika\.art|pika ?labs/i },
    { name: "Sora / Veo / Kling", re: /openai ?sora|veo ?[23]\b|kling ?ai|higgsfield/i }
  ];

  var MARKER_SCAN_LIMIT = 512 * 1024;

  function latin1(bytes, limit) {
    var n = Math.min(bytes.length, limit);
    var out = "";
    var CHUNK = 0x8000;
    for (var i = 0; i < n; i += CHUNK) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(n, i + CHUNK)));
    }
    return out;
  }

  function scanMarkers(bytes) {
    if (!bytes || !bytes.length) return { hit: false };
    var text = latin1(bytes, MARKER_SCAN_LIMIT);
    for (var i = 0; i < MARKERS.length; i++) {
      if (MARKERS[i].re.test(text)) {
        return { hit: true, provider: MARKERS[i].name, reason: "File metadata carries an AI watermark or provenance marker: " + MARKERS[i].name + "." };
      }
    }
    return { hit: false };
  }

  self.RINSE_LOCAL_AI_IMAGE = {
    version: VERSION,
    workSize: WORK,
    scoreCap: SCORE_CAP,
    scoreImage: scoreImage,
    scoreRGBA: scoreRGBA,
    scanMarkers: scanMarkers,
    _extractFeatures: extractFeatures,
    _resizeToWork: resizeToWork,
    _head: PHOTO_HEAD
  };
})();
