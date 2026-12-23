// ============================================================
// P2P Messenger — 基于 PeerJS + WebRTC DataChannel
// 支持：文本、图片、视频（分块传输 + 背压控制）
// ============================================================

const CHUNK_SIZE = 64 * 1024;        // 每块 64KB
const MAX_BUFFER = 8 * 1024 * 1024;  // 发送缓冲区上限 8MB

let peer = null;
let conn = null;
let myId = null;

// 文件接收状态
let receivingFile = null;  // { name, mime, size, chunks: [], received: 0 }

// DOM 元素
const $ = (id) => document.getElementById(id);

// ---------- 初始化 Peer ----------
function initPeer() {
  peer = new Peer();  // 使用免费公共信令服务器

  peer.on('open', (id) => {
    myId = id;
    $('my-id').textContent = id;
    setStatus('等待对方连接...', '');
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
    setStatus('连接错误：' + err.message, 'error');
  });
}

// ---------- 发起连接 ----------
function connectToPeer() {
  const targetId = $('peer-id-input').value.trim();
  if (!targetId) {
    setStatus('请输入对方的 ID', 'error');
    return;
  }
  if (targetId === myId) {
    setStatus('不能连接自己', 'error');
    return;
  }

  setStatus('正在连接...', '');
  conn = peer.connect(targetId, { reliable: true });

  conn.on('open', () => {
    setupConnection();
  });

  conn.on('error', (err) => {
    setStatus('连接失败：' + err.message, 'error');
  });
}

// ---------- 连接建立后的设置 ----------
function setupConnection() {
  $('connect-panel').classList.add('hidden');
  $('chat-panel').classList.remove('hidden');
  $('peer-label').textContent = conn.peer.slice(0, 8) + '...';

  conn.on('data', handleIncomingData);

  conn.on('close', () => {
    setStatus('对方已断开', '');
    resetToConnectPanel();
  });

  conn.on('error', (err) => {
    console.error('Connection error:', err);
  });

  addSystemMessage('已连接，开始聊天吧');
}

// ---------- 接收数据（统一入口） ----------
function handleIncomingData(data) {
  // 文本消息
  if (typeof data === 'string') {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'text') {
        addMessage(msg.content, 'theirs');
      } else if (msg.type === 'file-start') {
        // 开始接收文件
        receivingFile = {
          name: msg.name,
          mime: msg.mime,
          size: msg.size,
          chunks: [],
          received: 0
        };
        addSystemMessage(`正在接收：${msg.name}`);
      } else if (msg.type === 'file-end') {
        // 文件接收完成
        if (receivingFile) {
          const blob = new Blob(receivingFile.chunks, { type: receivingFile.mime });
          const url = URL.createObjectURL(blob);
          displayReceivedFile(receivingFile.mime, url, receivingFile.name);
          receivingFile = null;
        }
      }
    } catch (e) {
      // 非 JSON 字符串，当作纯文本
      addMessage(data, 'theirs');
    }
    return;
  }

  // 二进制数据（文件分块）
  if (data instanceof ArrayBuffer && receivingFile) {
    receivingFile.chunks.push(data);
    receivingFile.received += data.byteLength;

    // 更新进度提示
    const pct = Math.round((receivingFile.received / receivingFile.size) * 100);
    updateTransferStatus(`接收中 ${pct}%`);

    if (receivingFile.received >= receivingFile.size) {
      // 接收完毕，等待 file-end 信号
      updateTransferStatus('接收完成');
    }
  }
}

// ---------- 发送文本 ----------
function sendText() {
  const input = $('message-input');
  const text = input.value.trim();
  if (!text || !conn || !conn.open) return;

  conn.send(JSON.stringify({ type: 'text', content: text }));
  addMessage(text, 'mine');
  input.value = '';
}

// ---------- 发送文件（图片/视频通用） ----------
async function sendFile(file) {
  if (!conn || !conn.open) return;

  // 发送文件元信息
  conn.send(JSON.stringify({
    type: 'file-start',
    name: file.name,
    mime: file.type,
    size: file.size
  }));

  addSystemMessage(`正在发送：${file.name}`);

  // 分块读取并发送
  let offset = 0;
  while (offset < file.size) {
    // 背压控制：缓冲区过大时等待
    if (conn.dataChannel && conn.dataChannel.bufferedAmount > MAX_BUFFER) {
      await waitForBufferDrain(conn.dataChannel);
    }

    const chunk = await readSlice(file, offset, offset + CHUNK_SIZE);
    conn.send(chunk);
    offset += chunk.byteLength;

    const pct = Math.round((offset / file.size) * 100);
    updateTransferStatus(`发送中 ${pct}%`);
  }

  // 发送结束信号
  conn.send(JSON.stringify({ type: 'file-end' }));
  updateTransferStatus('发送完成');
  setTimeout(() => updateTransferStatus(''), 2000);
}

// 读取文件片段为 ArrayBuffer
function readSlice(file, start, end) {
  return new Promise((resolve, reject) => {
    const slice = file.slice(start, end);
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsArrayBuffer(slice);
  });
}

// 等待发送缓冲区排空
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

// ---------- UI 辅助函数 ----------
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
    // 其他文件类型，提供下载链接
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
  // 复用最后一条系统消息或新建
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

// ---------- 事件绑定 ----------
document.addEventListener('DOMContentLoaded', () => {
  initPeer();

  // 复制 ID
  $('copy-id-btn').addEventListener('click', () => {
    if (myId) {
      navigator.clipboard.writeText(myId);
      setStatus('已复制 ID', 'success');
    }
  });

  // 连接按钮
  $('connect-btn').addEventListener('click', connectToPeer);
  $('peer-id-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectToPeer();
  });

  // 发送文本
  $('send-btn').addEventListener('click', sendText);
  $('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendText();
  });

  // 发送图片
  $('send-image-btn').addEventListener('click', () => $('image-input').click());
  $('image-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) sendFile(file);
    e.target.value = '';
  });

  // 发送视频
  $('send-video-btn').addEventListener('click', () => $('video-input').click());
  $('video-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) sendFile(file);
    e.target.value = '';
  });

  // 断开连接
  $('disconnect-btn').addEventListener('click', () => {
    if (conn) conn.close();
    resetToConnectPanel();
  });
});
