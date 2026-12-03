import {
  acceptInvite, getSettings, getUser, handleAuthCallback, login, logout, requestPasswordRecovery, signup, updateUser,
} from '@netlify/identity';
export { default as JSZip } from 'jszip';

const byId = (id) => document.getElementById(id);
const fileTypes = new Map([
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp'], ['gif', 'image/gif'],
  ['mp4', 'video/mp4'], ['webm', 'video/webm'],
]);

export async function openUpload(options) {
  const dialog = byId('upload-dialog');
  if (!dialog.controller) dialog.controller = createUploadController(options);
  await dialog.controller();
}

function createUploadController({ albums, refreshGallery, previewGallery }) {
  const dialog = byId('upload-dialog');
  const notice = byId('upload-notice');
  const close = byId('upload-close');
  const loginForm = byId('owner-login');
  const resetForm = byId('owner-reset');
  const uploadForm = byId('media-upload');
  const email = byId('owner-email');
  const password = byId('owner-password');
  const album = byId('upload-album');
  const files = byId('upload-files');
  const publish = byId('upload-publish');
  const fileList = byId('upload-files-list');
  const albumList = byId('upload-albums');
  const signOut = byId('owner-logout');
  const scope = byId('upload-scope');
  let queue = [];
  let busy = false;
  let previewOnly = false;
  let inviteToken = '';

  function showMessage(message = '', error = false) {
    notice.textContent = message;
    notice.dataset.error = String(error);
  }

  function updateAlbums() {
    albumList.replaceChildren(...albums().map((name) => {
      const option = document.createElement('option');
      option.value = name;
      return option;
    }));
  }

  function showForm(form) {
    for (const item of [loginForm, resetForm, uploadForm]) item.hidden = item !== form;
    if (form === uploadForm) updateAlbums();
    if (dialog.open) form?.querySelector('input')?.focus();
  }

  function showUploadForm(preview) {
    previewOnly = preview;
    publish.textContent = preview ? 'Preview selected files' : 'Publish selected files';
    signOut.hidden = preview;
    scope.textContent = preview
      ? 'Preview only. Files stay in this tab and disappear when you refresh.'
      : 'Published photos and videos are visible to anyone who visits the gallery.';
    showForm(uploadForm);
  }

  function setBusy(active) {
    busy = active;
    close.disabled = active;
    for (const control of dialog.querySelectorAll('input, form button')) control.disabled = active;
    publish.disabled = busy || !queue.some((entry) => entry.state === 'ready' || entry.state === 'error');
  }

  function renderQueue() {
    fileList.replaceChildren(...queue.map(({ file, status, state }) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      const detail = document.createElement('small');
      row.dataset.state = state;
      name.textContent = file.name;
      detail.textContent = status;
      row.append(name, detail);
      return row;
    }));
    publish.disabled = busy || !queue.some((entry) => entry.state === 'ready' || entry.state === 'error');
  }

  async function checkOwner() {
    const response = await fetch('/api/gallery/owner');
    if (response.ok) {
      showUploadForm(false);
      showMessage();
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (response.status === 503 && data.code === 'preview_only') {
      showUploadForm(true);
      showMessage('Publishing isn’t set up yet. You can still preview photos and videos in an album.');
      return;
    }
    if (response.status === 403) await logout().catch(() => {});
    showForm(loginForm);
    if (response.status === 401) showMessage();
    else showMessage(data.error || 'Owner sign-in is temporarily unavailable.', true);
  }

  async function authAction(action, fallback) {
    if (busy) return;
    setBusy(true);
    showMessage();
    try { await action(); }
    catch { showMessage(fallback, true); }
    finally {
      password.value = '';
      setBusy(false);
    }
  }

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });

  loginForm.addEventListener('submit', (event) => {
    event.preventDefault();
    authAction(async () => {
      await login(email.value.trim(), password.value);
      await checkOwner();
    }, 'Sign-in failed. Check your email and password, and confirm your email if this is your first time.');
  });

  byId('owner-create').addEventListener('click', () => {
    if (!loginForm.reportValidity()) return;
    if (password.value.length < 8) { showMessage('Choose a password with at least 8 characters.', true); return; }
    authAction(async () => {
      const settings = await getSettings();
      if (settings.disableSignup || settings.autoconfirm !== false) {
        showMessage('New owner logins require email confirmation. If you already have an account, sign in instead.', true);
        return;
      }
      await signup(email.value.trim(), password.value);
      showMessage('Check your inbox for the confirmation link, then return here to publish photos.');
    }, 'The account could not be created. If you already have a login, sign in or reset your password.');
  });

  byId('owner-recover').addEventListener('click', () => {
    if (!email.reportValidity()) return;
    authAction(async () => {
      await requestPasswordRecovery(email.value.trim());
      showMessage('If an account exists for this email, you’ll receive a password reset link.');
    }, 'A reset link could not be requested right now. Please try again.');
  });

  resetForm.addEventListener('submit', (event) => {
    event.preventDefault();
    authAction(async () => {
      const field = byId('owner-new-password');
      if (inviteToken) await acceptInvite(inviteToken, field.value);
      else await updateUser({ password: field.value });
      inviteToken = '';
      resetForm.reset();
      await checkOwner();
    }, 'The new password could not be saved. Try requesting a fresh reset link.');
  });

  signOut.addEventListener('click', () => {
    authAction(async () => {
      await logout();
      uploadForm.reset();
      queue = [];
      renderQueue();
      showForm(loginForm);
      showMessage('Signed out.');
    }, 'Sign-out did not finish. Please try again.');
  });

  files.addEventListener('change', () => {
    showMessage();
    if (files.files.length > 20) {
      files.value = '';
      showMessage('Choose up to 20 files at a time.', true);
    }
    queue = Array.from(files.files, (file) => {
      const type = fileTypes.get(file.name.split('.').pop().toLowerCase());
      const maxMB = type?.startsWith('video/') ? 25 : 10;
      let status = '';
      if (!type) status = 'Use JPG, PNG, WebP, GIF, MP4 or WebM';
      else if (!file.size) status = 'This file is empty';
      else if (file.size > maxMB * 1024 * 1024) status = `Over the ${maxMB} MB limit`;
      return { file, type, state: status ? 'invalid' : 'ready', status: status || (previewOnly ? 'Ready to preview' : 'Ready to publish') };
    });
    renderQueue();
  });

  uploadForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || publish.disabled) return;
    const name = album.value.trim();
    if (!name) { showMessage('Enter an album name.', true); album.focus(); return; }
    setBusy(true);
    const pending = queue.filter((entry) => entry.state === 'ready' || entry.state === 'error' || (previewOnly && entry.state === 'done'));
    const selected = [];
    let saved = 0;
    try {
      for (const [index, entry] of pending.entries()) {
        const progress = previewOnly ? 'Preparing preview' : 'Publishing';
        showMessage(`${progress} ${index + 1} of ${pending.length}…`);
        entry.status = `${progress}…`;
        entry.state = 'uploading';
        renderQueue();
        try {
          const poster = await thumbnail(entry.file, entry.type);
          if (previewOnly) selected.push({ file: entry.file, type: entry.type, thumbnail: poster });
          else await uploadMedia(entry.file, name, poster);
          entry.state = 'done';
          entry.status = previewOnly ? 'In preview' : 'Published';
          saved++;
        } catch (error) {
          entry.state = 'error';
          entry.status = error.message || 'This file could not be processed. Try again.';
          if (error.status === 401 || error.status === 403) break;
        }
        renderQueue();
      }
      const failed = pending.length - saved;
      const skipped = queue.filter((entry) => entry.state === 'invalid').length;
      if (previewOnly) {
        if (saved) previewGallery(name, selected);
        if (saved && !failed && !skipped) {
          dialog.close();
        } else {
          showMessage(`${saved} in preview. ${failed + skipped} could not be added. See details below.`, true);
        }
      } else {
        const refreshed = !saved || await refreshGallery(name);
        if (saved) updateAlbums();
        const message = `${saved} ${saved === 1 ? 'file' : 'files'} published. ${failed ? `${failed} not published. See details below. ` : ''}${skipped ? `${skipped} skipped. ` : ''}${refreshed ? '' : 'Refresh the page to see the gallery.'}`;
        showMessage(message.trim(), failed > 0);
      }
      if (!failed) files.value = '';
    } finally { setBusy(false); renderQueue(); }
  });

  return async function showUpload() {
    if (dialog.open) return;
    dialog.showModal();
    const hasCallback = /(?:^|[&#])(?:access_token|confirmation_token|recovery_token|invite_token|email_change_token)=/.test(location.hash);
    if (hasCallback) byId('gallery').scrollIntoView();
    showForm(null);
    showMessage('Checking owner sign-in…');
    try {
      const callback = hasCallback ? await handleAuthCallback() : null;
      if (callback?.type === 'invite' || callback?.type === 'recovery') {
        inviteToken = callback.token || '';
        showForm(resetForm);
        showMessage('Set your new password to continue.');
        return;
      }
      await getUser().catch(() => null);
      await checkOwner();
    } catch {
      showForm(loginForm);
      showMessage('Owner sign-in could not be checked. Try signing in again.', true);
    }
  };
}

function loadVideoFrame(video, url) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(false), 10000);
    const finish = (ready) => {
      clearTimeout(timeout);
      video.onloadeddata = video.onseeked = video.onloadedmetadata = video.onerror = null;
      if (ready) resolve();
      else reject(new Error('Could not read this video. Try exporting it as an MP4 with H.264 video.'));
    };
    const frameReady = () => { if (video.readyState >= 2 && video.videoWidth) finish(true); };
    video.onloadeddata = video.onseeked = frameReady;
    video.onloadedmetadata = () => {
      if (!video.videoWidth) finish(false);
      else if (video.readyState >= 2) frameReady();
      else if (Number.isFinite(video.duration) && video.duration > 0) video.currentTime = Math.min(0.1, video.duration / 2);
    };
    video.onerror = () => finish(false);
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.src = url;
  });
}

async function thumbnail(file, type) {
  const url = URL.createObjectURL(file);
  let video;
  try {
    let source, width, height;
    if (type.startsWith('video/')) {
      video = document.createElement('video');
      await loadVideoFrame(video, url);
      source = video;
      width = video.videoWidth;
      height = video.videoHeight;
    } else {
      const image = new Image();
      image.src = url;
      try { await image.decode(); }
      catch { throw new Error('Could not read this image. Try saving it as JPG.'); }
      source = image;
      width = image.naturalWidth;
      height = image.naturalHeight;
    }
    const scale = Math.min(1, 640 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const drawing = canvas.getContext('2d');
    if (!drawing) throw new Error('Could not prepare the preview.');
    drawing.fillStyle = '#151515';
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    drawing.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob) throw new Error('Could not prepare the preview.');
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    if (video) { video.removeAttribute('src'); video.load(); }
    URL.revokeObjectURL(url);
  }
}

async function uploadMedia(file, album, preview) {
  const data = new FormData();
  data.set('album', album);
  data.set('media', file);
  data.set('thumb', preview.blob, 'preview.jpg');
  data.set('w', preview.width);
  data.set('h', preview.height);
  const response = await fetch('/api/gallery', { method: 'POST', body: data });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || 'Upload failed. Try again.'), { status: response.status });
  }
}
