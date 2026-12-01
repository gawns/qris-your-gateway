/* Self-hosted ISO/IEC 18004 QR Code encoder (Versions 1-40, Byte mode, ECC L/M/Q/H).
 * No external dependencies; attaches QRCodeGen to globalThis. */
(function (root) {
  'use strict';

  var ECC_MAP = {
    L: { idx: 0, fmt: 1 },
    M: { idx: 1, fmt: 0 },
    Q: { idx: 2, fmt: 3 },
    H: { idx: 3, fmt: 2 }
  };

  var ECC_CODEWORDS_PER_BLOCK = [
    [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30]
  ];

  var NUM_ERROR_CORRECTION_BLOCKS = [
    [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81]
  ];

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.prototype.slice.call(new TextEncoder().encode(str));
    }
    var utf8 = unescape(encodeURIComponent(str));
    var out = new Array(utf8.length);
    for (var i = 0; i < utf8.length; i++) out[i] = utf8.charCodeAt(i);
    return out;
  }

  function appendBits(val, len, bb) {
    for (var i = len - 1; i >= 0; i--) bb.push((val >>> i) & 1);
  }

  function getBit(x, i) {
    return ((x >>> i) & 1) !== 0;
  }

  function getNumRawDataModules(ver) {
    var res = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      var numAlign = Math.floor(ver / 7) + 2;
      res -= (25 * numAlign - 10) * numAlign - 55;
      if (ver >= 7) res -= 36;
    }
    return res;
  }

  function getNumDataCodewords(ver, eccIdx) {
    return Math.floor(getNumRawDataModules(ver) / 8) - ECC_CODEWORDS_PER_BLOCK[eccIdx][ver] * NUM_ERROR_CORRECTION_BLOCKS[eccIdx][ver];
  }

  function getAlignmentPatternPositions(ver) {
    if (ver === 1) return [];
    var numAlign = Math.floor(ver / 7) + 2;
    var step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
    var res = [6];
    for (var pos = ver * 4 + 10; res.length < numAlign; pos -= step) res.splice(1, 0, pos);
    return res;
  }

  function rsMultiply(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }

  function rsComputeDivisor(degree) {
    var res = new Array(degree);
    for (var i = 0; i < degree; i++) res[i] = 0;
    res[degree - 1] = 1;
    var root = 1;
    for (var j = 0; j < degree; j++) {
      for (var k = 0; k < degree; k++) {
        res[k] = rsMultiply(res[k], root);
        if (k + 1 < degree) res[k] ^= res[k + 1];
      }
      root = rsMultiply(root, 0x02);
    }
    return res;
  }

  function rsComputeRemainder(data, divisor) {
    var res = divisor.map(function () { return 0; });
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ res.shift();
      res.push(0);
      for (var j = 0; j < divisor.length; j++) res[j] ^= rsMultiply(divisor[j], factor);
    }
    return res;
  }

  function encode(text, eccLevel) {
    var ecc = ECC_MAP[String(eccLevel || 'M').toUpperCase()] || ECC_MAP.M;
    var bytes = toUtf8Bytes(String(text || ''));
    var ver = 1;
    var usedBits = 0;
    for (ver = 1; ver <= 40; ver++) {
      var ccBits = ver <= 9 ? 8 : 16;
      usedBits = 4 + ccBits + bytes.length * 8;
      var capBits = getNumDataCodewords(ver, ecc.idx) * 8;
      if (usedBits <= capBits) break;
    }
    if (ver > 40) throw new Error('Data terlalu panjang untuk QR Code');

    var dataCapBytes = getNumDataCodewords(ver, ecc.idx);
    var bb = [];
    appendBits(0x4, 4, bb); // Byte mode
    appendBits(bytes.length, ver <= 9 ? 8 : 16, bb);
    for (var bi = 0; bi < bytes.length; bi++) appendBits(bytes[bi], 8, bb);

    var dataCapBits = dataCapBytes * 8;
    appendBits(0, Math.min(4, dataCapBits - bb.length), bb);
    while (bb.length % 8 !== 0) bb.push(0);
    for (var padByte = 0xec; bb.length < dataCapBits; padByte ^= 0xec ^ 0x11) {
      appendBits(padByte, 8, bb);
    }

    var dataCodewords = new Array(dataCapBytes);
    for (var i = 0; i < dataCapBytes; i++) dataCodewords[i] = 0;
    for (var b = 0; b < bb.length; b++) {
      dataCodewords[b >>> 3] |= bb[b] << (7 - (b & 7));
    }

    // Add ECC & interleave blocks
    var numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecc.idx][ver];
    var blockEccLen = ECC_CODEWORDS_PER_BLOCK[ecc.idx][ver];
    var rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
    var numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    var shortBlockLen = Math.floor(rawCodewords / numBlocks);
    var rsDiv = rsComputeDivisor(blockEccLen);

    var blocks = [];
    var k = 0;
    for (var bl = 0; bl < numBlocks; bl++) {
      var datLen = shortBlockLen - blockEccLen + (bl < numShortBlocks ? 0 : 1);
      var dat = dataCodewords.slice(k, k + datLen);
      k += datLen;
      var eccBytes = rsComputeRemainder(dat, rsDiv);
      if (bl < numShortBlocks) dat.push(0);
      blocks.push(dat.concat(eccBytes));
    }

    var allCodewords = [];
    for (var ci = 0; ci < blocks[0].length; ci++) {
      for (var bj = 0; bj < blocks.length; bj++) {
        if (ci !== shortBlockLen - blockEccLen || bj >= numShortBlocks) {
          allCodewords.push(blocks[bj][ci]);
        }
      }
    }

    // Build matrix
    var size = ver * 4 + 17;
    var modules = [];
    var isFunction = [];
    for (var r = 0; r < size; r++) {
      modules.push(new Array(size).fill(false));
      isFunction.push(new Array(size).fill(false));
    }

    function setFunctionModule(x, y, isDark) {
      modules[y][x] = isDark;
      isFunction[y][x] = true;
    }

    function drawFinderPattern(x, y) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var dist = Math.max(Math.abs(dx), Math.abs(dy));
          var xx = x + dx;
          var yy = y + dy;
          if (0 <= xx && xx < size && 0 <= yy && yy < size) {
            setFunctionModule(xx, yy, dist !== 2 && dist !== 4);
          }
        }
      }
    }

    function drawAlignmentPattern(x, y) {
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }

    function drawFormatBits(mask) {
      var data = (ecc.fmt << 3) | mask;
      var rem = data;
      for (var i2 = 0; i2 < 10; i2++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      var bits = ((data << 10) | rem) ^ 0x5412;
      for (var i3 = 0; i3 <= 5; i3++) setFunctionModule(8, i3, getBit(bits, i3));
      setFunctionModule(8, 7, getBit(bits, 6));
      setFunctionModule(8, 8, getBit(bits, 7));
      setFunctionModule(7, 8, getBit(bits, 8));
      for (var i4 = 9; i4 < 15; i4++) setFunctionModule(14 - i4, 8, getBit(bits, i4));
      for (var i5 = 0; i5 < 8; i5++) setFunctionModule(size - 1 - i5, 8, getBit(bits, i5));
      for (var i6 = 8; i6 < 15; i6++) setFunctionModule(8, size - 15 + i6, getBit(bits, i6));
      setFunctionModule(8, size - 8, true);
    }

    function drawVersion() {
      if (ver < 7) return;
      var rem = ver;
      for (var i2 = 0; i2 < 12; i2++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var bits = (ver << 12) | rem;
      for (var i3 = 0; i3 < 18; i3++) {
        var bit = getBit(bits, i3);
        var a = size - 11 + (i3 % 3);
        var b2 = Math.floor(i3 / 3);
        setFunctionModule(a, b2, bit);
        setFunctionModule(b2, a, bit);
      }
    }

    // Timing patterns
    for (var ti = 0; ti < size; ti++) {
      setFunctionModule(6, ti, ti % 2 === 0);
      setFunctionModule(ti, 6, ti % 2 === 0);
    }
    // Finder patterns
    drawFinderPattern(3, 3);
    drawFinderPattern(size - 4, 3);
    drawFinderPattern(3, size - 4);
    // Alignment patterns
    var alignPos = getAlignmentPatternPositions(ver);
    for (var ai = 0; ai < alignPos.length; ai++) {
      for (var aj = 0; aj < alignPos.length; aj++) {
        if (!((ai === 0 && aj === 0) || (ai === 0 && aj === alignPos.length - 1) || (ai === alignPos.length - 1 && aj === 0))) {
          drawAlignmentPattern(alignPos[ai], alignPos[aj]);
        }
      }
    }
    drawFormatBits(0);
    drawVersion();

    // Place codewords
    var bitIdx = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j2 = 0; j2 < 2; j2++) {
          var x = right - j2;
          var upward = ((right + 1) & 2) === 0;
          var y = upward ? size - 1 - vert : vert;
          if (!isFunction[y][x] && bitIdx < allCodewords.length * 8) {
            modules[y][x] = getBit(allCodewords[bitIdx >>> 3], 7 - (bitIdx & 7));
            bitIdx++;
          }
        }
      }
    }

    function applyMask(mask) {
      for (var y = 0; y < size; y++) {
        for (var x = 0; x < size; x++) {
          var inv = false;
          switch (mask) {
            case 0: inv = (x + y) % 2 === 0; break;
            case 1: inv = y % 2 === 0; break;
            case 2: inv = x % 3 === 0; break;
            case 3: inv = (x + y) % 3 === 0; break;
            case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
            case 5: inv = ((x * y) % 2 + (x * y) % 3) === 0; break;
            case 6: inv = ((x * y) % 2 + (x * y) % 3) % 2 === 0; break;
            case 7: inv = ((x + y) % 2 + (x * y) % 3) % 2 === 0; break;
          }
          if (inv && !isFunction[y][x]) modules[y][x] = !modules[y][x];
        }
      }
    }

    function finderPenaltyCountPatterns(runHistory) {
      var n = runHistory[1];
      var core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 && runHistory[4] === n && runHistory[5] === n;
      return (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 1 : 0) +
             (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 1 : 0);
    }

    function finderPenaltyTerminateAndCount(currentRunColor, currentRunLength, runHistory) {
      if (currentRunColor) {
        finderPenaltyAddHistory(currentRunLength, runHistory);
        currentRunLength = 0;
      }
      currentRunLength += size;
      finderPenaltyAddHistory(currentRunLength, runHistory);
      return finderPenaltyCountPatterns(runHistory);
    }

    function finderPenaltyAddHistory(currentRunLength, runHistory) {
      if (runHistory[0] === 0) currentRunLength += size;
      runHistory.pop();
      runHistory.unshift(currentRunLength);
    }

    function getPenaltyScore() {
      var result = 0;
      for (var y = 0; y < size; y++) {
        var runColor = false;
        var runX = 0;
        var runHistory = [0, 0, 0, 0, 0, 0, 0];
        for (var x = 0; x < size; x++) {
          if (modules[y][x] === runColor) {
            runX++;
            if (runX === 5) result += 3;
            else if (runX > 5) result++;
          } else {
            finderPenaltyAddHistory(runX, runHistory);
            if (!runColor) result += finderPenaltyCountPatterns(runHistory) * 40;
            runColor = modules[y][x];
            runX = 1;
          }
        }
        result += finderPenaltyTerminateAndCount(runColor, runX, runHistory) * 40;
      }
      for (var x2 = 0; x2 < size; x2++) {
        var runColor2 = false;
        var runY = 0;
        var runHistory2 = [0, 0, 0, 0, 0, 0, 0];
        for (var y2 = 0; y2 < size; y2++) {
          if (modules[y2][x2] === runColor2) {
            runY++;
            if (runY === 5) result += 3;
            else if (runY > 5) result++;
          } else {
            finderPenaltyAddHistory(runY, runHistory2);
            if (!runColor2) result += finderPenaltyCountPatterns(runHistory2) * 40;
            runColor2 = modules[y2][x2];
            runY = 1;
          }
        }
        result += finderPenaltyTerminateAndCount(runColor2, runY, runHistory2) * 40;
      }
      for (var y3 = 0; y3 < size - 1; y3++) {
        for (var x3 = 0; x3 < size - 1; x3++) {
          var c = modules[y3][x3];
          if (c === modules[y3][x3 + 1] && c === modules[y3 + 1][x3] && c === modules[y3 + 1][x3 + 1]) result += 3;
        }
      }
      var dark = 0;
      for (var y4 = 0; y4 < size; y4++) {
        for (var x4 = 0; x4 < size; x4++) {
          if (modules[y4][x4]) dark++;
        }
      }
      var total = size * size;
      var k2 = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
      result += k2 * 10;
      return result;
    }

    var bestMask = 0;
    var minPenalty = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      applyMask(mask);
      drawFormatBits(mask);
      var p = getPenaltyScore();
      if (p < minPenalty) {
        minPenalty = p;
        bestMask = mask;
      }
      applyMask(mask);
    }
    applyMask(bestMask);
    drawFormatBits(bestMask);

    return {
      version: ver,
      size: size,
      mask: bestMask,
      ecc: String(eccLevel || 'M').toUpperCase(),
      modules: modules
    };
  }

  function drawToCanvas(canvas, text, opts) {
    if (!canvas || !canvas.getContext) return null;
    opts = opts || {};
    var qr = encode(text, opts.ecc || 'M');
    var margin = typeof opts.margin === 'number' ? opts.margin : 4;
    var scale = typeof opts.scale === 'number' ? opts.scale : Math.max(4, Math.floor(260 / (qr.size + margin * 2)));
    var dim = (qr.size + margin * 2) * scale;
    canvas.width = dim;
    canvas.height = dim;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = opts.light || '#FFFFFF';
    ctx.fillRect(0, 0, dim, dim);
    ctx.fillStyle = opts.dark || '#0F1D44';
    for (var y = 0; y < qr.size; y++) {
      for (var x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) {
          ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
        }
      }
    }
    return qr;
  }

  root.QRCodeGen = {
    encode: encode,
    drawToCanvas: drawToCanvas
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
