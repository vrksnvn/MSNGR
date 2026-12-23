// ============================================================
// P2P Messenger — на основе PeerJS + WebRTC DataChannel
// Поддержка: текст, изображения, видео (фрагментация + контроль backpressure)
// ============================================================

const CHUNK_SIZE = 64 * 1024;        // размер фрагмента 64KB
const MAX_BUFFER = 8 * 1024 * 1024;  // лимит буфера отправки 8MB

let peer = null;
let conn = null;
let myId = null;

// Состояние приёма файла
let receivingFile = null;  // { name, mime, size, chunks: [], received: 0 }

// DOM-элементы
const $ = (id) => document.getElementById(id);

// ---------- Инициализация Peer ----------
function initPeer() {
  peer = new Peer();  // бесплатный публичный сигнальный сервер

  peer.on('open', (id) => {
    myId = id;
    $('my-id').textContent = id;
    setStatus('Ожидание подключения собеседника...', '');
  });

  peer.on('connection', (incomingConn) => {
    if (conn && conn.open) {
      incomingConn.close();
      return;
    }
    conn = incomingConn;
    setupConnection();
  });

  peer.on('error', (err) => {
    console.error('Peer error:', err);
    setStatus('Ошибка соединения: ' + err.message, 'error');
  });
}

// ---------- Исходящее подключение ----------
function connectToPeer() {
  const targetId = $('peer-id-input').value.trim();
  if (!targetId) {
    setStatus('Введите ID собеседника', 'error');
    return;
  }
  if (targetId === myId) {
    setStatus('Нельзя подключиться к самому себе', 'error');
    return;
  }

  setStatus('Подключение...', '');
  conn = peer.connect(targetId, { reliable: true });

  conn.on('open', () => {
    setupConnection();
  });

  conn.on('error', (err) => {
    setStatus('Ошибка подключения: ' + err.message, 'error');
  });
}

// ---------- Настройка после установки соединения ----------
function setupConnection() {
  $('connect-panel').classList.add('hidden');
  $('chat-panel').classList.remove('hidden');
  $('peer-label').textContent = conn.peer.slice(0, 8) + '...';

  conn.on('data', handleIncomingData);

  conn.on('close', () => {
    setStatus('Собеседник отключился', '');
    resetToConnectPanel();
  });

  conn.on('error', (err) => {
    console.error('Connection error:', err);
  });

  addSystemMessage('Подключено. Начинайте общение');
}

// ---------- Приём данных (единая точка входа) ----------
function handleIncomingData(data) {
  // Текстовые сообщения
  if (typeof data === 'string') {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'text') {
        addMessage(msg.content, 'theirs');
      } else if (msg.type === 'file-start') {
        // Начало приёма файла
        receivingFile = {
          name: msg.name,
          mime: msg.mime,
          size: msg.size,
          chunks: [],
          received: 0
        };
        addSystemMessage(`Получение: ${msg.name}`);
      } else if (msg.type === 'file-end') {
        // Файл получен полностью
        if (receivingFile) {
          const blob = new Blob(receivingFile.chunks, { type: receivingFile.mime });
          const url = URL.createObjectURL(blob);
          displayReceivedFile(receivingFile.mime, url, receivingFile.name);
          receivingFile = null;
        }
      }
    } catch (e) {
      // Не JSON-строка — считаем обычным текстом
      addMessage(data, 'theirs');
    }
    return;
  }

  // Бинарные данные (фрагменты файла)
  if (data instanceof ArrayBuffer && receivingFile) {
    receivingFile.chunks.push(data);
    receivingFile.received += data.byteLength;

    // Обновление индикатора прогресса
    const pct = Math.round((receivingFile.received / receivingFile.size) * 100);
    updateTransferStatus(`Получение ${pct}%`);

    if (receivingFile.received >= receivingFile.size) {
      // Приём завершён, ждём сигнал file-end
      updateTransferStatus('Получение завершено');
    }
  }
}

// ---------- Отправка текста ----------
function sendText() {
  const input = $('message-input');
  const text = input.value.trim();
  if (!text || !conn || !conn.open) return;

  conn.send(JSON.stringify({ type: 'text', content: text }));
  addMessage(text, 'mine');
  input.value = '';
}

// ---------- Отправка файла (универсально для фото/видео) ----------
async function sendFile(file) {
  if (!conn || !conn.open) return;

  // Отправляем метаданные файла
  conn.send(JSON.stringify({
    type: 'file-start',
    name: file.name,
    mime: file.type,
    size: file.size
  }));

  addSystemMessage(`Отправка: ${file.name}`);

  // Читаем и отправляем по фрагментам
  let offset = 0;
  while (offset < file.size) {
    // Контроль backpressure: ждём, если буфер слишком большой
    if (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFER) {
      await waitForBufferDrain(conn.dataChannel);
    }

    const chunk = await readSlice(file, offset, offset + CHUNK_SIZE);
    conn.send(chunk);
    offset += chunk.byteLength;

    const pct = Math.round((offset / file.size) * 100);
    updateTransferStatus(`Отправка ${pct}%`);
  }

  // Сигнал окончания
  conn.send(JSON.stringify({ type: 'file-end' }));
  updateTransferStatus('Отправка завершена');
  setTimeout(() => updateTransferStatus(''), 2000);
}

// Чтение фрагмента файла как ArrayBuffer
function readSlice(file, start, end) {
  return new Promise((resolve, reject) => {
    const slice = file.slice(start, end);
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsArrayBuffer(slice);
  });
}

// Ожидание опустошения буфера отправки
function waitForBufferDrain(dc) {
  return new Promise((resolve) => {
    const check = () => {
      if (dc.bufferedAmount <= MAX_BUFFER / 2) {
        resolve();
      } else {
        setTimeout(check, 50);
      }
    };
    check();
  });
}

// ---------- Вспомогательные функции UI ----------
function addMessage(content, side) {
  const div = document.createElement('div');
  div.className = `msg ${side}`;
  div.textContent = content;
  $('messages').appendChild(div);
  scrollToBottom();
}

function addSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'transfer-status';
  div.textContent = text;
  $('messages').appendChild(div);
  scrollToBottom();
}

function displayReceivedFile(mime, url, name) {
  const div = document.createElement('div');
  div.className = 'msg theirs';

  if (mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = name;
    div.appendChild(img);
  } else if (mime.startsWith('video/')) {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    div.appendChild(video);
  } else {
    // Прочие файлы — ссылка на скачивание
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.textContent = `📎 ${name}`;
    div.appendChild(a);
  }

  const meta = document.createElement('div');
  meta.className = 'file-meta';
  meta.textContent = name;
  div.appendChild(meta);

  $('messages').appendChild(div);
  scrollToBottom();
}

function scrollToBottom() {
  const messages = $('messages');
  messages.scrollTop = messages.scrollHeight;
}

function setStatus(text, type) {
  const el = $('status-msg');
  el.textContent = text;
  el.className = 'status' + (type ? ' ' + type : '');
}

function updateTransferStatus(text) {
  const messages = $('messages');
  const last = messages.lastElementChild;
  if (last && last.classList.contains('transfer-status')) {
    last.textContent = text;
  } else if (text) {
    addSystemMessage(text);
  }
}

function resetToConnectPanel() {
  $('chat-panel').classList.add('hidden');
  $('connect-panel').classList.remove('hidden');
  $('messages').innerHTML = '';
  conn = null;
  receivingFile = null;
}

// ---------- Привязка событий ----------
document.addEventListener('DOMContentLoaded', () => {
  initPeer();

  // Копирование ID
  $('copy-id-btn').addEventListener('click', () => {
    if (myId) {
      navigator.clipboard.writeText(myId);
      setStatus('ID скопирован', 'success');
    }
  });

  // Кнопка подключения
  $('connect-btn').addEventListener('click', connectToPeer);
  $('peer-id-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectToPeer();
  });

  // Отправка текста
  $('send-btn').addEventListener('click', sendText);
  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendText();
  });

  // Отправка фото
  $('send-image-btn').addEventListener('click', () => $('image-input').click());
  $('image-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) sendFile(file);
    e.target.value = '';
  });

  // Отправка видео
  $('send-video-btn').addEventListener('click', () => $('video-input').click());
  $('video-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) sendFile(file);
    e.target.value = '';
  });

  // Отключение
  $('disconnect-btn').addEventListener('click', () => {
    if (conn) conn.close();
    resetToConnectPanel();
  });
});
