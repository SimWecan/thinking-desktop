/** 商标导入：只保存取景参数，浏览器始终播放原文件（含透明通道、帧延时与循环次数）。 */
"use strict";

const openIconEditor = (() => {
  const dialog = $("cropDialog"), stage = $("cropStage"), frame = $("cropFrame");
  const img = $("cropImage"), sample = $("cropSample"), slider = $("cropZoom");
  const apply = $("cropApply"), cancel = $("cropCancel");
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  let source, file, url, crop, drag, saving = false;

  function draw() {
    const { left, top, right, bottom, zoom } = crop;
    // 移动和缩放时至少保留一小段图像在选框中，包括非正方形原图。
    const side = Math.max(img.naturalWidth, img.naturalHeight);
    const w = img.naturalWidth / side * zoom, h = img.naturalHeight / side * zoom;
    const dx = w / 2 - Math.min(w / 2, .025), dy = h / 2 - Math.min(h / 2, .025);
    crop.x = clamp(crop.x, left - .5 - dx, right - .5 + dx);
    crop.y = clamp(crop.y, top - .5 - dy, bottom - .5 + dy);
    img.style.transform = `translate(${crop.x * 100}%, ${crop.y * 100}%) scale(${zoom})`;
    frame.style.inset = `${top * 100}% ${(1 - right) * 100}% ${(1 - bottom) * 100}% ${left * 100}%`;
    slider.value = Math.round(zoom * 100);
    $("cropPercent").value = slider.value + "%";
    TDIcon.apply(sample, TDIcon.selection(crop));
  }

  function reset() {
    crop = { left: 0, top: 0, right: 1, bottom: 1, x: 0, y: 0, zoom: 1 };
    draw();
  }

  function zoomTo(percent) {
    if (!crop || saving) return;
    const zoom = clamp(Math.round(percent), Number(slider.min), Number(slider.max)) / 100;
    const cx = (crop.left + crop.right - 1) / 2, cy = (crop.top + crop.bottom - 1) / 2;
    crop.x = cx + (crop.x - cx) * zoom / crop.zoom;
    crop.y = cy + (crop.y - cy) * zoom / crop.zoom;
    crop.zoom = zoom;
    draw();
  }

  slider.oninput = () => zoomTo(slider.value);
  stage.onwheel = (e) => {
    e.preventDefault();
    zoomTo(Number(slider.value) - Math.sign(e.deltaY) * 5);
  };
  stage.onpointerdown = (e) => {
    if (!crop || saving || e.button !== 0 || drag) return;
    stage.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, corner: e.target.dataset.corner, start: { ...crop } };
  };
  stage.onpointermove = (e) => {
    if (!drag || drag.id !== e.pointerId || saving) return;
    const { corner, start } = drag;
    const size = stage.getBoundingClientRect().width;
    const dx = (e.clientX - drag.x) / size, dy = (e.clientY - drag.y) / size;
    if (corner) {
      const min = Math.max(.1, 38 / size);
      if (corner.includes("w")) crop.left = clamp(start.left + dx, 0, start.right - min);
      else crop.right = clamp(start.right + dx, start.left + min, 1);
      if (corner.includes("n")) crop.top = clamp(start.top + dy, 0, start.bottom - min);
      else crop.bottom = clamp(start.bottom + dy, start.top + min, 1);
    } else {
      crop.x = start.x + dx;
      crop.y = start.y + dy;
    }
    draw();
  };
  stage.onlostpointercapture = () => { drag = null; };
  stage.onkeydown = (e) => {
    if (!crop || saving || !e.key.startsWith("Arrow")) return;
    e.preventDefault();
    const step = e.shiftKey ? .05 : .01;
    if (e.key === "ArrowLeft") crop.x -= step;
    if (e.key === "ArrowRight") crop.x += step;
    if (e.key === "ArrowUp") crop.y -= step;
    if (e.key === "ArrowDown") crop.y += step;
    draw();
  };

  $("cropReset").onclick = reset;
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (e) => { if (saving) e.preventDefault(); };
  dialog.onclose = () => {
    img.removeAttribute("src");
    sample.removeAttribute("src");
    URL.revokeObjectURL(url);
    file = url = crop = drag = null;
  };
  function controls(ready) {
    slider.disabled = $("cropReset").disabled = apply.disabled = !ready;
    cancel.disabled = saving;
  }
  img.onload = () => {
    if (!dialog.open) return;
    reset();
    sample.src = url;
    controls(true);
  };
  img.onerror = () => { $("cropError").textContent = t("cropInvalid"); };

  apply.onclick = async () => {
    if (!crop || saving) return;
    saving = true;
    controls(false);
    $("cropError").textContent = "";
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reader.onabort = reject;
        reader.readAsDataURL(file);
      });
      const result = await agentsPost({ source, dataUrl, iconCrop: TDIcon.selection(crop) }, "/agents/icon");
      if (!result.ok || !result.iconUrl) throw new Error("icon");
      applyUploadedIcon(source, result);
      dialog.close();
      bindNote(t("gifUpdated"));
    } catch {
      $("cropError").textContent = t("gifFailed");
    } finally {
      saving = false;
      controls(true);
    }
  };

  return (agent, image) => {
    source = agent.source;
    file = image;
    url = URL.createObjectURL(file);
    $("cropTarget").textContent = agent.name;
    $("cropError").textContent = "";
    controls(false);
    dialog.showModal();
    img.src = url;
  };
})();
