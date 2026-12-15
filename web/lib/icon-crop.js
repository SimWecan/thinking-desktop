/** 保留原始动图。编辑区、缩略图和托盘均使用等比居中的正方形 img，外层负责裁切。 */
(function (root) {
  "use strict";

  // 编辑区坐标以边长为 1。选框长边填满图标，短边居中留透明边，不拉伸。
  function selection({ left, top, right, bottom, zoom, x, y }) {
    const width = right - left, height = bottom - top;
    const side = Math.max(width, height);
    return {
      zoom: zoom / side,
      x: (0.5 + x - (left + right) / 2) / side,
      y: (0.5 + y - (top + bottom) / 2) / side,
      width: width / side, height: height / side,
    };
  }

  function apply(img, crop) {
    const s = img.style;
    if (!crop) {
      s.transform = s.clipPath = s.objectFit = s.borderRadius = "";
      return;
    }
    const { zoom, x, y, width, height } = crop;
    // clip-path 在 transform 前作用于图像自身，故将选框边距反算回原始尺寸。
    const inset = (size, offset) => Math.max(0, 50 - (size / 2 + offset) * 100 / zoom) + "%";
    s.objectFit = "contain";
    s.borderRadius = "0";
    s.clipPath = `inset(${inset(height, y)} ${inset(width, -x)} ${inset(height, -y)} ${inset(width, x)})`;
    s.transform = `translate(${x * 100}%, ${y * 100}%) scale(${zoom})`;
  }

  root.TDIcon = { selection, apply };
})(typeof window !== "undefined" ? window : globalThis);
