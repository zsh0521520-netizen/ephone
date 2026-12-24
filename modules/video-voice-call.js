// ============================================================
// video-voice-call.js
// 来源：script.js 第 25404 ~ 26812 行
// 功能：视频通话 & 语音通话 & 拍一拍 & 通话消息操作
// ============================================================

(function () {
  // state 通过全局作用域访问（window.state，由 init-and-state.js 初始化）

  let videoCallState = {
    isActive: false,
    isAwaitingResponse: false,
    isGroupCall: false,
    activeChatId: null,
    initiator: null,
    startTime: null,
    participants: [],
    isUserParticipating: true,
    callHistory: [],
    preCallContext: ""
  };

  let voiceCallState = {
    isActive: false,
    isAwaitingResponse: false,
    isGroupCall: false,
    activeChatId: null,
    initiator: null,
    startTime: null,
    participants: [],
    isUserParticipating: true,
    callHistory: [],
    preCallContext: ""
  };

  let callTimerInterval = null;
  let voiceCallTimerInterval = null;
  let videoCallRequestController = null;
  let voiceCallRequestController = null;
  let outgoingVoiceCall = null;
  let videoCallSessionId = 0;
  let lastVideoCallTimestamp = 0;
  let voiceCallSessionId = 0;
  let voiceCallDraftWrite = Promise.resolve();
  let voiceCallDraftReady = Promise.resolve(null);
  let voiceCallDraftHeartbeatAt = 0;

  const CALL_API_HISTORY_MAX = 60;
  const VIDEO_CALL_REPLY_TIMEOUT_MS = 90_000;
  const VOICE_CALL_DECISION_TIMEOUT_MS = 90_000;

  function abortCallRequest(controller) {
    if (controller && !controller.signal.aborted) controller.abort();
  }

  function resetCallState(callState) {
    Object.assign(callState, {
      isActive: false,
      isAwaitingResponse: false,
      isGroupCall: false,
      activeChatId: null,
      initiator: null,
      callRequester: null,
      startTime: null,
      participants: [],
      isUserParticipating: true,
      callHistory: [],
      preCallContext: "",
      recordId: null
    });
  }

  function clonePersistableCallMessage(message) {
    const cloned = { ...message };
    if (Array.isArray(cloned.content)) {
      cloned.content = cloned.content.map(part => {
        if (part?.type === 'image_url') {
          return { type: 'text', text: '[通话中的临时摄像头画面未长期保存]' };
        }
        return part && typeof part === 'object' ? { ...part } : part;
      });
    }
    return cloned;
  }

  // 活动草稿、异常恢复与请求失效保护参考并独立改写自：
  // https://github.com/yxlforever/YYY/commit/ece2d6bec633ced55c89af3871f96c97ebf3aa7e
  function queueVoiceCallDraftUpdate(mutator) {
    const recordId = voiceCallState.recordId;
    if (!recordId) return Promise.resolve();
    voiceCallDraftWrite = voiceCallDraftWrite
      .catch(() => {})
      .then(() => db.callRecords.get(recordId))
      .then(record => {
        if (!record || record.status !== 'active') return;
        mutator(record);
        record.lastUpdatedAt = Date.now();
        return db.callRecords.put(record);
      })
      .catch(error => console.error('[语音通话] 保存通话草稿失败:', error));
    return voiceCallDraftWrite;
  }

  function persistVoiceCallMessage(message) {
    const persistedMessage = clonePersistableCallMessage(message);
    return queueVoiceCallDraftUpdate(record => {
      record.transcript = Array.isArray(record.transcript) ? record.transcript : [];
      const index = record.transcript.findIndex(item => item.timestamp === persistedMessage.timestamp);
      if (index >= 0) record.transcript[index] = persistedMessage;
      else record.transcript.push(persistedMessage);
    });
  }

  function updateVoiceCallDraftMessage(timestamp, content) {
    return queueVoiceCallDraftUpdate(record => {
      const message = Array.isArray(record.transcript)
        ? record.transcript.find(item => item.timestamp === timestamp)
        : null;
      if (message) message.content = content;
    });
  }

  function deleteVoiceCallDraftMessage(timestamp) {
    return queueVoiceCallDraftUpdate(record => {
      record.transcript = Array.isArray(record.transcript)
        ? record.transcript.filter(item => item.timestamp !== timestamp)
        : [];
    });
  }

  async function recoverInterruptedVoiceCalls() {
    try {
      const activeRecords = await db.callRecords
        .filter(record => record.callType === 'voice' && record.status === 'active')
        .toArray();
      for (const record of activeRecords) {
        try {
          const fallbackTime = Date.now();
          const endCandidate = Number(record.lastUpdatedAt || record.startTime || record.timestamp);
          const endTime = Number.isFinite(endCandidate) ? endCandidate : fallbackTime;
          const startCandidate = Number(record.startTime || record.timestamp);
          const startTime = Number.isFinite(startCandidate) ? startCandidate : endTime;
          const duration = Math.max(0, Math.floor((endTime - startTime) / 1000));
          await db.callRecords.update(record.id, {
            status: 'interrupted',
            endReason: 'app_terminated',
            endTime,
            duration,
            lastUpdatedAt: fallbackTime
          });

          const chat = state.chats[record.chatId];
          if (!chat || !Array.isArray(chat.history)) continue;
          if (chat.history.some(message => message.callRecordId === record.id)) continue;
          const durationText = `${Math.floor(duration / 60)}分${duration % 60}秒`;
          const summaryMessage = {
            role: record.initiator === 'user' ? 'user' : 'assistant',
            content: `语音通话意外中断，时长 ${durationText}`,
            timestamp: endTime,
            callRecordId: record.id
          };
          if (chat.isGroup && summaryMessage.role === 'assistant') {
            summaryMessage.senderName = record.callRequester || chat.members?.[0]?.originalName || chat.name;
          }
          chat.history.push(summaryMessage);
          await db.chats.put(chat);
        } catch (recordError) {
          console.error('[语音通话] 恢复单条异常中断记录失败:', record.id, recordError);
        }
      }
    } catch (error) {
      console.error('[语音通话] 恢复异常中断记录失败:', error);
    }
  }


  async function handleInitiateCall() {
    if (!state.activeChatId || videoCallState.isActive || videoCallState.isAwaitingResponse) return;

    const chat = state.chats[state.activeChatId];
    videoCallState.isGroupCall = chat.isGroup;
    videoCallState.isAwaitingResponse = true;
    videoCallState.initiator = 'user';
    videoCallState.activeChatId = chat.id;
    videoCallState.isUserParticipating = true;

    showOutgoingCallScreen('video', chat);

    const requestMessage = {
      role: 'system',
      content: chat.isGroup ?
        `[系统提示：用户 (${chat.settings.myNickname || '我'}) 发起了群视频通话请求。请你们各自决策，并使用 "group_call_response" 指令，设置 "decision" 为 "join" 或 "decline" 来回应。]` :
        `[系统提示：用户向你发起了视频通话请求。请根据你的人设，使用 "video_call_response" 指令，并设置 "decision" 为 "accept" 或 "reject" 来回应。]`,
      timestamp: Date.now(),
      isHidden: true,
    };
    chat.history.push(requestMessage);
    await db.chats.put(chat);


    await triggerAiResponse({ chatId: chat.id, apiPath: '聊天 → 视频通话', apiAction: '群成员决定是否加入视频通话',
      apiTrigger: '点发起视频通话', apiMessage: requestMessage });
  }

  function showOutgoingCallScreen(callType, chat) {
    const screen = document.getElementById('outgoing-call-screen');
    screen.dataset.callType = callType;
    document.getElementById('outgoing-call-avatar').src = chat.isGroup
      ? chat.settings.myAvatar || defaultMyGroupAvatar
      : chat.settings.aiAvatar || defaultAvatar;
    document.getElementById('outgoing-call-name').textContent = chat.isGroup ? chat.settings.myNickname || '我' : chat.name;
    screen.querySelector('.caller-text').textContent = chat.isGroup ? '正在呼叫所有成员...' : '正在呼叫...';
    showScreen('outgoing-call-screen');
  }

  function cancelOutgoingCall() {
    const screen = document.getElementById('outgoing-call-screen');
    if (screen.dataset.callType === 'voice') {
      finishOutgoingVoiceCall(outgoingVoiceCall);
      return;
    }
    videoCallState.isAwaitingResponse = false;
    showScreen('chat-interface-screen');
  }


  function startVideoCall() {
    const chat = state.chats[videoCallState.activeChatId];
    if (!chat) return;

    abortCallRequest(videoCallRequestController);
    videoCallRequestController = null;
    videoCallSessionId += 1;
    setVideoCallReplyPending(false);
    videoCallState.isActive = true;
    videoCallState.isAwaitingResponse = false;
    videoCallState.startTime = Date.now();
    videoCallState.callHistory = [];


    const preCallHistory = chat.history.slice(-10);
    videoCallState.preCallContext = preCallHistory.map(msg => {
      const sender = msg.role === 'user' ? (chat.settings.myNickname || '我') : (msg.senderName || chat.name);
      return `${sender}: ${String(msg.content).substring(0, 50)}...`;
    }).join('\n');


    updateParticipantAvatars();

    document.getElementById('video-call-main').innerHTML = `<em>${videoCallState.isGroupCall ? '群聊已建立...' : '正在接通...'}</em>`;
    showScreen('video-call-screen');

    // 应用视频通话优化设置
    if (typeof window.applyVideoOptimizationToCall === 'function') {
      window.applyVideoOptimizationToCall(chat);
    }

    document.getElementById('user-speak-btn').style.display = videoCallState.isUserParticipating ? 'block' : 'none';
    document.getElementById('join-call-btn').style.display = videoCallState.isUserParticipating ? 'none' : 'block';

    if (callTimerInterval) clearInterval(callTimerInterval);
    callTimerInterval = setInterval(updateCallTimer, 1000);
    updateCallTimer();

    triggerAiInCallAction();
  }

  function minimizeVideoCall() {
    if (!videoCallState.isActive) return;


    document.getElementById('video-call-restore-btn').style.display = 'flex';


    showScreen('chat-interface-screen');


    console.log("视频通话已最小化。");
  }


  function restoreVideoCall() {
    if (!videoCallState.isActive) return;


    document.getElementById('video-call-restore-btn').style.display = 'none';


    showScreen('video-call-screen');
    console.log("视频通话已恢复。");
  }

  async function endVideoCall() {
    if (!videoCallState.isActive) return;
    const endingSessionId = ++videoCallSessionId;
    abortCallRequest(videoCallRequestController);
    videoCallRequestController = null;
    const isPrivateVideo = !videoCallState.isGroupCall;
    const initiator = videoCallState.initiator;
    if (isPrivateVideo) {
      videoCallState.isActive = false;
      setVideoCallReplyPending(false);
    }
    stopTtsQueue();
    document.getElementById('video-call-restore-btn').style.display = 'none';
    const duration = Math.floor((Date.now() - videoCallState.startTime) / 1000);
    const durationText = `${Math.floor(duration / 60)}分${duration % 60}秒`;
    const endCallText = `通话结束，时长 ${durationText}`;

    const chat = state.chats[videoCallState.activeChatId];
    let saveError = null;
    const apiOperation = globalThis.ApiCallInspector?.step(null, null, {
      path: '聊天 → 视频通话', chat, trigger: '结束通话',
      target: { id: videoCallState.startTime, type: '本次视频通话' }
    });
    if (chat) {

      const participantsData = [];
      if (videoCallState.isGroupCall) {
        videoCallState.participants.forEach(p => participantsData.push({
          name: p.originalName,
          avatar: p.avatar
        }));
        if (videoCallState.isUserParticipating) {
          participantsData.unshift({
            name: chat.settings.myNickname || '我',
            avatar: chat.settings.myAvatar || defaultMyGroupAvatar
          });
        }
      } else {
        participantsData.push({
          name: chat.name,
          avatar: chat.settings.aiAvatar || defaultAvatar
        });
        participantsData.unshift({
          name: '我',
          avatar: chat.settings.myAvatar || defaultAvatar
        });
      }

      const transcript = isPrivateVideo
        ? videoCallState.callHistory.map(message => ({
            role: message.role,
            content: (message.videoType === 'narration' ? '[旁白] ' : '') +
              getVideoCallMessageText(clonePersistableCallMessage(message).content),
            timestamp: message.timestamp
          }))
        : videoCallState.callHistory.map(clonePersistableCallMessage);
      const callRecord = {
        chatId: videoCallState.activeChatId,
        timestamp: Date.now(),
        duration: duration,
        participants: participantsData,
        transcript
      };
      try {
        await db.callRecords.add(callRecord);
      } catch (error) {
        if (!isPrivateVideo) throw error;
        saveError = error;
      }


      let summaryMessage = {
        role: initiator === 'user' ? 'user' : 'assistant',
        content: endCallText,
        timestamp: Date.now(),
      };
      if (chat.isGroup && summaryMessage.role === 'assistant') {
        summaryMessage.senderName = videoCallState.callRequester || chat.members[0]?.originalName || chat.name;
      }
      chat.history.push(summaryMessage);






      const callTranscriptForAI = (isPrivateVideo ? transcript : videoCallState.callHistory).map(h => {
        const sender = h.role === 'user' ? (chat.settings.myNickname || '我') : (isPrivateVideo ? chat.name : h.senderName);
        return `${sender}: ${h.content}`;
      }).join('\n');



      summarizeCallTranscript(chat.id, callTranscriptForAI, apiOperation);


      const hiddenReactionInstruction = {
        role: 'system',
        content: `[系统指令：视频通话刚刚结束。请你以角色的口吻，向用户主动发送一两条消息，来自然地总结这次通话的要点、确认达成的约定，或者表达你的感受。]`,
        timestamp: Date.now() + 1,
        isHidden: true
      };
      chat.history.push(hiddenReactionInstruction);


      try {
        await db.chats.put(chat);
      } catch (error) {
        if (!isPrivateVideo) throw error;
        saveError = error;
      }
    }


    if (videoCallSessionId !== endingSessionId) return;
    clearInterval(callTimerInterval);
    callTimerInterval = null;

    // 停止摄像头
    if (typeof stopCamera === 'function') {
      stopCamera();
    }

    if (videoCallSessionId === endingSessionId) resetCallState(videoCallState);


    if (chat) {
      openChat(chat.id);
      if (saveError) {
        console.warn('视频通话记录保存失败。', saveError);
        await showCustomAlert('保存通话记录失败', '通话已结束，请检查本地存储。');
        return;
      }
      triggerAiResponse({ chatId: chat.id, apiOperation, apiPath: '聊天 → 视频通话', apiAction: '生成通话结束后的聊天回复' });
    }
  }




  function updateParticipantAvatars() {
    const grid = document.getElementById('participant-avatars-grid');
    grid.innerHTML = '';
    const chat = state.chats[videoCallState.activeChatId];
    if (!chat) return;

    let participantsToRender = [];


    if (videoCallState.isGroupCall) {

      participantsToRender = [...videoCallState.participants];

      if (videoCallState.isUserParticipating) {
        participantsToRender.unshift({
          id: 'user',
          name: chat.settings.myNickname || '我',
          avatar: chat.settings.myAvatar || defaultMyGroupAvatar
        });
      }
    } else {

      participantsToRender.push({
        id: 'ai',
        name: chat.name,
        avatar: chat.settings.aiAvatar || defaultAvatar
      });
    }

    participantsToRender.forEach(p => {
      const wrapper = document.createElement('div');
      wrapper.className = 'participant-avatar-wrapper';
      wrapper.dataset.participantId = p.id;
      const displayName = p.groupNickname || p.name;
      wrapper.innerHTML = `
            <img src="${p.avatar}" class="participant-avatar" alt="${displayName}">
            <div class="participant-name">${displayName}</div>
        `;
      grid.appendChild(wrapper);
    });
  }


  function handleUserJoinCall() {
    if (!videoCallState.isActive || videoCallState.isUserParticipating) return;

    videoCallState.isUserParticipating = true;
    updateParticipantAvatars();


    document.getElementById('user-speak-btn').style.display = 'block';
    document.getElementById('join-call-btn').style.display = 'none';


    triggerAiInCallAction("[系统提示：用户加入了通话]");
  }



  function updateCallTimer() {
    if (!videoCallState.isActive) return;
    const elapsed = Math.floor((Date.now() - videoCallState.startTime) / 1000);
    const minutes = Math.floor(elapsed / 60);
    const seconds = elapsed % 60;
    document.getElementById('call-timer').textContent = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }


  function showIncomingCallModal(callType = 'video', chat = null) {
    // 如果没有传入 chat，则从 state 中获取
    if (!chat) {
      const activeChatId = callType === 'video' ? videoCallState.activeChatId : voiceCallState.activeChatId;
      chat = state.chats[activeChatId];
    }
    if (!chat) return;

    const callTypeText = callType === 'video' ? '视频通话' : '语音通话';
    const callTypeTextShort = callType === 'video' ? '视频' : '语音';

    if (chat.isGroup) {
      const currentCallState = callType === 'video' ? videoCallState : voiceCallState;
      const requesterName = currentCallState.callRequester || chat.members[0]?.name || '一位成员';
      document.getElementById('caller-avatar').src = chat.settings.groupAvatar || defaultGroupAvatar;
      document.getElementById('caller-name').textContent = chat.name;
      document.querySelector('.incoming-call-content .caller-text').textContent = `${requesterName} 邀请你加入群${callTypeTextShort}`;
    } else {
      document.getElementById('caller-avatar').src = chat.settings.aiAvatar || defaultAvatar;
      document.getElementById('caller-name').textContent = chat.name;
      document.querySelector('.incoming-call-content .caller-text').textContent = `邀请你${callTypeText}`;
    }

    // 保存通话类型到 modal 的 dataset 中，以便接听/拒绝时使用
    const modal = document.getElementById('incoming-call-modal');
    const previousType = modal.dataset.callType;
    if (previousType && previousType !== callType && modal.classList.contains('visible')) {
      const previousCall = previousType === 'video' ? videoCallState : voiceCallState;
      previousCall.isAwaitingResponse = false;
    }
    modal.dataset.callType = callType;
    modal.classList.add('visible');
  }



  function hideIncomingCallModal() {
    document.getElementById('incoming-call-modal').classList.remove('visible');
  }


  function setVideoCallReplyPending(pending) {
    for (const id of ['user-speak-btn', 'regenerate-call-btn']) {
      const button = document.getElementById(id);
      if (button) button.disabled = pending;
    }
  }

  function nextVideoCallTimestamp() {
    lastVideoCallTimestamp = Math.max(Date.now(), lastVideoCallTimestamp + 1);
    return lastVideoCallTimestamp;
  }

  function getVideoCallMessageText(content) {
    if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
    return content.filter(part => part?.type === 'text').map(part => part.text).join('\n');
  }

  function getVideoCallResponseText(data, isGemini) {
    if (isGemini) {
      const parts = data?.candidates?.[0]?.content?.parts;
      return Array.isArray(parts) ? parts.filter(part => !part?.thought && typeof part?.text === 'string')
        .map(part => part.text).join('') : '';
    }
    const content = data?.choices?.[0]?.message?.content;
    if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
    return content.map(part => {
      if (typeof part === 'string') return part;
      return !part?.thought && ['text', 'output_text'].includes(part?.type) && typeof part.text === 'string' ? part.text : '';
    }).join('');
  }

  function parseVideoCallReply(text) {
    if (!text.trim()) return [];
    const reply = [];
    for (const part of parseAiResponse(text, { cleanTextFallback: true })) {
      const content = typeof part?.content === 'string' ? part.content.trim() : '';
      if (!content || !['narration', 'dialogue', 'text'].includes(part.type)) continue;
      // 无法解析的 JSON 不适合作为对白显示或朗读。
      if (part.textFallback && /(?:^|\n)\s*(?:```(?:json\b|\s*[\[{])|\[\s*[{"]|\{\s*["}])/i.test(content)) continue;
      reply.push({ type: part.type === 'narration' ? 'narration' : 'dialogue', content });
    }
    return reply;
  }

  function buildVideoCallHistoryForApi(history) {
    const messages = [];
    let turn;
    for (const message of buildCallHistoryForApi(history)) {
      if (message.role === 'assistant' && message.videoType) {
        if (!turn || turn.id !== message.videoTurnId) {
          turn = { id: message.videoTurnId, parts: [] };
          messages.push(turn);
        }
        turn.parts.push({ type: message.videoType, content: message.content });
      } else {
        turn = null;
        messages.push(message);
      }
    }
    return messages.map(message => message.parts
      ? { role: 'assistant', content: JSON.stringify(message.parts) }
      : message);
  }

  function showVideoCallReplyError(callFeed, message, regenerate, sessionId, apiOperation) {
    const notice = document.createElement('div');
    notice.className = 'call-message-bubble video-call-reply-error';
    notice.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = message;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = '重试本轮';
    retry.addEventListener('click', () => {
      if (sessionId === videoCallSessionId && callFeed.querySelector('.video-call-reply-error') === notice) {
        return triggerAiInCallAction(null, { regenerate, apiOperation, retryReason: message });
      }
    });
    notice.appendChild(text);
    notice.appendChild(retry);
    callFeed.appendChild(notice);
    callFeed.scrollTop = callFeed.scrollHeight;
  }

  function renderVideoCallReply(callFeed, reply, chat, interleavedMode, replaceFrom) {
    const turnId = nextVideoCallTimestamp();
    const entries = reply.map(({ type, content }) => ({
      role: 'assistant',
      videoType: type,
      videoTurnId: turnId,
      timestamp: type === 'narration' && !interleavedMode ? turnId : nextVideoCallTimestamp(),
      content
    }));
    const dialogues = entries.filter(message => message.videoType === 'dialogue');
    const narrations = entries.filter(message => message.videoType === 'narration');
    // 合并显示共用一条气泡，但请求历史保留旁白的原始位置。
    const display = interleavedMode ? entries : [
      ...(narrations.length ? [{ ...narrations[0], content: narrations.map(message => message.content).join(' ') }] : []),
      ...dialogues
    ];

    const history = videoCallState.callHistory;
    if (replaceFrom !== null) {
      const removed = history.splice(replaceFrom);
      for (const timestamp of new Set(removed.map(message => message.timestamp))) {
        callFeed.querySelector(`[data-timestamp="${timestamp}"]`)?.remove();
        window.cancelCallMessageTts?.(chat.id, timestamp);
      }
    }
    history.push(...entries);
    for (const message of display) {
      const bubble = document.createElement('div');
      const isNarration = message.videoType === 'narration';
      bubble.className = `call-message-bubble ${isNarration ? 'ai-narration' : 'ai-speech'}`;
      if (isNarration) {
        bubble.style.color = '#999';
        bubble.style.fontStyle = 'italic';
      }
      bubble.textContent = message.content;
      bubble.dataset.timestamp = message.timestamp;
      addLongPressListener(bubble, () => showCallMessageActions(message.timestamp));
      callFeed.appendChild(bubble);
    }

    if (!dialogues.length) return;
    const voiceId = chat.settings.enableTts !== false && window.ttsProvider?.voiceId(chat);
    if (voiceId) {
      for (const message of dialogues) {
        playVideoCallPureTTS(message.content, voiceId, chat.id, message.timestamp);
      }
    }
    const avatar = document.querySelector('.participant-avatar-wrapper[data-participant-id="ai"] .participant-avatar');
    if (avatar) {
      avatar.classList.add('speaking');
      const textLength = dialogues.reduce((length, message) => length + message.content.length, 0);
      setTimeout(() => avatar.classList.remove('speaking'), Math.min(textLength * 200, 5000));
    }
  }

  async function triggerAiInCallAction(userInput = null, { regenerate = false, apiOperation, retryReason } = {}) {
    if (!videoCallState.isActive) return;

    const chat = state.chats[videoCallState.activeChatId];
    if (!chat) return;
    const isPrivateVideo = !videoCallState.isGroupCall;
    if (isPrivateVideo && videoCallRequestController) return;
    const history = videoCallState.callHistory;
    const lastUserSpeechIndex = regenerate ? history.findLastIndex(message => message.role === 'user') : -1;
    if (regenerate && lastUserSpeechIndex === -1) {
      alert('通话中还没有你的发言，无法重新生成回应。');
      return;
    }
    const {
      proxyUrl,
      apiKey,
      model
    } = state.apiConfig;
    const callFeed = document.getElementById('video-call-main');
    const userNickname = chat.settings.myNickname || '我';

    let worldBookContent = '';
    // 获取所有应该使用的世界书ID（包括手动选择的和全局的）
    let allWorldBookIds = [...(chat.settings.linkedWorldBookIds || [])];
    // 添加所有全局世界书
    state.worldBooks.forEach(wb => {
      if (wb.isGlobal && !allWorldBookIds.includes(wb.id)) {
        allWorldBookIds.push(wb.id);
      }
    });

    if (allWorldBookIds.length > 0) {
      const linkedContents = allWorldBookIds.map(bookId => {
        const worldBook = state.worldBooks.find(wb => wb.id === bookId);
        const content = Array.isArray(worldBook?.content)
          ? worldBook.content.filter(entry => entry.enabled !== false).map(entry => entry.content).filter(Boolean).join('\n\n')
          : worldBook?.content;
        return content ? `\n\n## 世界书: ${worldBook.name}\n${content}` : '';
      }).filter(Boolean).join('');
        if (linkedContents) {
          worldBookContent = `# --- 世界书 (World Book) ---
# 【最高优先级指令：绝对真理】
# 以下内容是你所在世界的"物理法则"和"基础常识"。
# 无论用户是否提及，你都【必须】时刻主动应用这些设定来指导你的思考和描写。
# 它们是无条件生效的，不需要触发词。
${linkedContents}
# --- 世界书设定结束 ---
`;
        }
      }
    if (userInput && videoCallState.isUserParticipating) {
      const userTimestamp = isPrivateVideo ? nextVideoCallTimestamp() : Date.now();
      const userBubble = document.createElement('div');
      userBubble.className = 'call-message-bubble user-speech';
      userBubble.textContent = userInput;
      userBubble.dataset.timestamp = userTimestamp;
      addLongPressListener(userBubble, () => showCallMessageActions(userTimestamp));
      callFeed.appendChild(userBubble);
      callFeed.scrollTop = callFeed.scrollHeight;

      // 检查是否启用真实摄像头并获取截图
      let userContent = userInput;
      if (chat.videoOptimization && chat.videoOptimization.enableRealCamera) {
        const capturedImage = window.getLastCameraCapture ? window.getLastCameraCapture() : null;
        if (capturedImage) {
          // 为支持视觉的模型构建多模态消息
          userContent = [
            { type: 'text', text: userInput },
            { type: 'image_url', image_url: { url: capturedImage } }
          ];
        }
      }

      videoCallState.callHistory.push({
        role: 'user',
        content: userContent,
        timestamp: userTimestamp
      });
    }

    const historyForRequest = regenerate ? history.slice(0, lastUserSpeechIndex + 1) : history;
    const latestUserMessage = isPrivateVideo ? historyForRequest.findLast(message => message.role === 'user') : null;
    const queryText = userInput || getVideoCallMessageText(latestUserMessage?.content);
    const longTermMemoryContent = getMemoryContextForPrompt(chat, { queryText });
    const longTermMemoryContext = longTermMemoryContent ? `\n# 长期记忆 (必须参考)\n${longTermMemoryContent}` : '';

    let inCallPrompt;
    if (videoCallState.isGroupCall) {
      const participantNames = videoCallState.participants.map(p => p.name);
      if (videoCallState.isUserParticipating) {
        participantNames.unshift(userNickname);
      }
      inCallPrompt = `
        # 你的任务
        你是一个群聊视频通话的导演。你的任务是扮演所有【除了用户以外】的AI角色，并以【第三人称旁观视角】来描述他们在通话中的所有动作和语言。
        # 核心规则
        1.  **【身份铁律】**: 用户的身份是【${userNickname}】。你【绝对不能】生成 \`name\` 字段为 **"${userNickname}"** 的发言。
        2.  **【视角铁律】**: 你的回复【绝对不能】使用第一人称"我"。
        3.  **格式**: 你的回复【必须】是一个JSON数组，每个对象代表一个角色的发言，格式为：\`{"name": "角色名", "speech": "*他笑了笑* 大家好啊！"}\`。
        4.  **角色扮演**: 严格遵守每个角色的设定。
        # 当前情景
        你们正在一个群视频通话中。
         ${longTermMemoryContext}
        **通话前的聊天摘要**:
        ${videoCallState.preCallContext}
        **当前参与者**: ${participantNames.join('、 ')}。
        **通话刚刚开始...**
        ${worldBookContent}
        现在，请根据【通话前摘要】和下面的【通话实时记录】，继续进行对话。
        `;
    } else {
      const openingContext = historyForRequest.length
        ? '通话已经接通，请接着实时记录回应用户最新的发言。'
        : videoCallState.initiator === 'user'
          ? '你刚刚接听了用户的视频通话请求。'
          : '用户刚刚接听了你主动发起的视频通话。';
      inCallPrompt = `
        # 你的任务
        你现在是一个场景描述引擎。你的任务是扮演 ${chat.name} (${chat.settings.aiPersona})，并以【第三人称旁观视角】来描述TA在视频通话中的所有动作和语言。
        # 核心规则
        1.  旁白用第三人称，只描述视频里看得到的动作、表情和场景。对话写角色实际说出口的话，可以使用第一人称。
        2.  **【格式要求】**: 你的回复【必须】是一个JSON数组，包含旁白和对话。格式如下：
           - 旁白（动作、表情描述）：\`{"type": "narration", "content": "他笑了笑，挠了挠头"}\`
           - 对话（角色说的话）：\`{"type": "dialogue", "content": "你好啊！"}\`
        3.  **【多句发言】**: 你可以一次说多句话，每句话作为独立的dialogue对象。例如：
           \`[{"type": "narration", "content": "他笑了笑"}, {"type": "dialogue", "content": "你好啊！"}, {"type": "dialogue", "content": "最近怎么样？"}]\`
        4.  按片段发生的自然顺序返回数组，只输出 JSON，避免加入格式说明。
        # 当前情景
        你正在和用户（${userNickname}，人设: ${chat.settings.myPersona}）进行视频通话。
        ${worldBookContent}
        ${longTermMemoryContext}
        **${openingContext}**
        **通话前的聊天摘要 (这是你们通话的原因，至关重要！)**:
        ${videoCallState.preCallContext}
        现在，请根据【通话前摘要】和下面的【通话实时记录】，继续进行对话。记住：必须返回JSON数组格式，区分旁白和对话。
        `;
    }


    const requestSessionId = videoCallSessionId;
    const apiTrace = globalThis.ApiCallInspector?.step(apiOperation,
      retryReason ? null : regenerate ? '重新生成通话回复' : userInput ? '回复通话发言' : '生成通话发言', {
        path: '聊天 → 视频通话', chat,
        trigger: retryReason ? '点重试本轮' : regenerate ? '点重新生成' : userInput ? '用户发言' : undefined,
        reason: retryReason, target: { id: videoCallState.startTime || requestSessionId, type: '本次视频通话' },
        message: historyForRequest.findLast(message => message.role === 'user')
      });
    abortCallRequest(videoCallRequestController);
    const requestController = new AbortController();
    videoCallRequestController = requestController;
    if (isPrivateVideo) {
      setVideoCallReplyPending(true);
      callFeed.querySelector('.video-call-reply-error')?.remove();
    }
    let failureMessage = '视频通话请求失败，请重试。';
    let timedOut = false;
    let timeoutId;
    try {
      const callTimeContext = window.TimeAwareness?.buildLocalContext(chat);
      if (callTimeContext) inCallPrompt += `\n\n${callTimeContext}`;
      if (window.CharacterNetwork) inCallPrompt = await window.CharacterNetwork.complete(inCallPrompt, chat, {
        baseline: worldBookContent, members: videoCallState.isGroupCall ? videoCallState.participants : undefined
      });
      const callGuidance = await window.GenerationAdjustments?.prepare(chat, { manual: !!userInput || regenerate });
      if (requestController.signal.aborted || requestSessionId !== videoCallSessionId || !videoCallState.isActive) return;
      if (callGuidance) inCallPrompt += callGuidance.block;
      const isGemini = proxyUrl === GEMINI_API_URL;
      const apiHistory = isPrivateVideo
        ? buildVideoCallHistoryForApi(historyForRequest)
        : buildCallHistoryForApi(historyForRequest);
      if (!apiHistory.length) {
        const firstLineTrigger = videoCallState.initiator === 'user' ? '*你按下了接听键...*' : '*对方按下了接听键...*';
        apiHistory.unshift({ role: 'user', content: firstLineTrigger });
      } else if (isPrivateVideo && isGemini && apiHistory[0].role === 'assistant') {
        apiHistory.unshift({ role: 'user', content: '以下是本次视频通话的实时记录。' });
      }
      const messagesForApi = [
        { role: 'system', content: inCallPrompt },
        ...apiHistory.map(({ role, content }) => ({ role, content }))
      ];

      const geminiConfig = isGemini
        ? toGeminiRequestData(model, apiKey, inCallPrompt, isPrivateVideo ? messagesForApi.slice(1) : messagesForApi)
        : null;
      if (isPrivateVideo) {
        timeoutId = setTimeout(() => {
          timedOut = true;
          requestController.abort();
        }, VIDEO_CALL_REPLY_TIMEOUT_MS);
      }
      const response = isGemini ? await fetch(geminiConfig.url, { ...geminiConfig.data, apiTrace, signal: requestController.signal }) : await fetch(`${proxyUrl}/v1/chat/completions`, {
        apiTrace,
        method: 'POST',
        signal: requestController.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: model,
          messages: messagesForApi,
          temperature: state.globalSettings?.apiTemperatureEnabled === false ? undefined : state.globalSettings?.apiTemperature ?? 0.8,
          ...(state.globalSettings.apiTopPEnabled && state.globalSettings.apiTopP !== undefined ? { top_p: state.globalSettings.apiTopP } : {}),
          ...(state.globalSettings.apiMaxTokensEnabled && state.globalSettings.apiMaxTokens !== undefined ? { max_tokens: state.globalSettings.apiMaxTokens } : {}),
          ...(state.globalSettings.apiPresencePenaltyEnabled && state.globalSettings.apiPresencePenalty !== undefined ? { presence_penalty: state.globalSettings.apiPresencePenalty } : {}),
          ...(state.globalSettings.apiFrequencyPenaltyEnabled && state.globalSettings.apiFrequencyPenalty !== undefined ? { frequency_penalty: state.globalSettings.apiFrequencyPenalty } : {})
        })
      });
      if (!response.ok) {
        if (isPrivateVideo) {
          failureMessage = `视频通话接口请求失败（HTTP ${response.status}）。`;
          throw new Error(failureMessage);
        }
        let errMsg = `HTTP ${response.status}`;
        try { const errData = await response.json(); errMsg = errData?.error?.message || errData?.message || errData?.detail || JSON.stringify(errData); } catch(e) { errMsg += ` (${response.statusText})`; }
        throw new Error(errMsg);
      }

      const data = await response.json();
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (timedOut) throw new Error('video call reply timed out');
      if (requestController.signal.aborted || requestSessionId !== videoCallSessionId || !videoCallState.isActive) return;

      const connectingElement = callFeed.querySelector('em');
      if (connectingElement) connectingElement.remove();
      if (!isPrivateVideo) {
        const aiResponse = isGemini ? data.candidates[0].content.parts[0].text : data.choices[0].message.content;
        const speechArray = parseAiResponse(aiResponse);
        speechArray.forEach(turn => {
          if (!turn.name || turn.name === userNickname || !turn.speech) return;
          const aiTimestamp = Date.now() + Math.random();
          const aiBubble = document.createElement('div');
          aiBubble.className = 'call-message-bubble ai-speech';
          aiBubble.innerHTML = `<strong>${turn.name}:</strong> ${turn.speech}`;
          aiBubble.dataset.timestamp = aiTimestamp;
          addLongPressListener(aiBubble, () => showCallMessageActions(aiTimestamp));
          callFeed.appendChild(aiBubble);
          videoCallState.callHistory.push({
            role: 'assistant',
            content: `${turn.name}: ${turn.speech}`,
            timestamp: aiTimestamp
          });

          const speaker = videoCallState.participants.find(p => p.name === turn.name);
          if (speaker) {
            const speakingAvatar = document.querySelector(`.participant-avatar-wrapper[data-participant-id="${speaker.id}"] .participant-avatar`);
            if (speakingAvatar) {
              speakingAvatar.classList.add('speaking');
              setTimeout(() => speakingAvatar.classList.remove('speaking'), 2000);
            }
          }
        });
      } else {
        const reply = parseVideoCallReply(getVideoCallResponseText(data, isGemini));
        if (!reply.length) {
          failureMessage = '模型没有返回可显示的回复。';
          throw new Error(failureMessage);
        }
        renderVideoCallReply(callFeed, reply, chat, chat.videoOptimization?.interleavedMode, regenerate ? lastUserSpeechIndex + 1 : null);
      }

      callFeed.scrollTop = callFeed.scrollHeight;
      if (callGuidance) {
        try {
          await window.GenerationAdjustments.consume(callGuidance);
        } catch (error) {
          console.warn('无法更新本轮通话的生成调整状态。', error);
        }
      }

    } catch (error) {
      if (requestSessionId !== videoCallSessionId || !videoCallState.isActive) return;
      if (!timedOut && (error.name === 'AbortError' || requestController.signal.aborted)) return;
      if (isPrivateVideo) {
        callFeed.querySelector('em')?.remove();
        showVideoCallReplyError(callFeed, timedOut ? '视频通话请求超时。' : failureMessage, regenerate, requestSessionId, apiTrace);
        return;
      }
      const errorBubble = document.createElement('div');
      errorBubble.className = 'call-message-bubble ai-speech';
      errorBubble.style.color = '#ff8a80';
      errorBubble.textContent = `[ERROR: ${error.message}]`;
      callFeed.appendChild(errorBubble);
      callFeed.scrollTop = callFeed.scrollHeight;
      videoCallState.callHistory.push({
        role: 'assistant',
        content: `[ERROR: ${error.message}]`
      });
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (videoCallRequestController === requestController) {
        videoCallRequestController = null;
        if (isPrivateVideo) setVideoCallReplyPending(false);
        trimCallHistory(videoCallState);
      }
    }
  }

  function buildCallHistoryForApi(history) {
    const recentHistory = Array.isArray(history) ? history.slice(-CALL_API_HISTORY_MAX) : [];
    let keptLatestImage = false;
    return recentHistory.slice().reverse().map(message => {
      if (!Array.isArray(message.content)) return message;
      const content = message.content.filter(part => {
        if (part?.type !== 'image_url') return true;
        if (keptLatestImage) return false;
        keptLatestImage = true;
        return true;
      });
      return { ...message, content };
    }).reverse();
  }

  function trimCallHistory(callState) {
    // 完整文字记录继续保留；这里只释放旧的临时摄像头 Base64，API 上下文另行限量。
    let keptLatestImage = false;
    for (let index = callState.callHistory.length - 1; index >= 0; index -= 1) {
      const message = callState.callHistory[index];
      if (!Array.isArray(message.content)) continue;
      message.content = message.content.map(part => {
        if (part?.type !== 'image_url') return part;
        if (!keptLatestImage) {
          keptLatestImage = true;
          return part;
        }
        return { type: 'text', text: '[较早的临时摄像头画面已释放]' };
      });
    }
  }

  function toggleCallButtons(isGroup) {
    document.getElementById('video-call-btn').style.display = isGroup ? 'none' : 'flex';
    document.getElementById('group-video-call-btn').style.display = isGroup ? 'flex' : 'none';
    document.getElementById('voice-call-btn').style.display = isGroup ? 'none' : 'flex';
    document.getElementById('group-voice-call-btn').style.display = isGroup ? 'flex' : 'none';
  }

  function updateVoiceCallSpeakButton(chat) {
    const button = document.getElementById('voice-user-speak-btn');
    if (!button) return;
    const mode = chat?.settings?.voiceCallInputMode || 'text';
    const label = mode === 'hold' ? '按住说话，松开发送' : mode === 'tap' ? '点击开始或结束录音' : '输入你想说的话';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.inputMode = mode;
  }

  // ==================== 语音通话功能 ====================

  function finishOutgoingVoiceCall(request, accepted = false) {
    if (!request || outgoingVoiceCall !== request) return false;
    outgoingVoiceCall = null;
    clearTimeout(request.timeout);
    if (!accepted) {
      abortCallRequest(request.controller);
      resetCallState(voiceCallState);
    }
    const screen = document.getElementById('outgoing-call-screen');
    if (screen.dataset.callType === 'voice') {
      delete screen.dataset.callType;
      if (!accepted && screen.classList.contains('active')) showScreen('chat-interface-screen');
    }
    return true;
  }

  async function getVoiceCallDecision(chat, { proxyUrl, apiKey, model }, signal) {
    const apiTrace = globalThis.ApiCallInspector?.step(null, '决定是否接听语音通话', { path: '聊天 → 语音通话', chat, trigger: '点发起语音通话' });
    let prompt = chat.isGroup ? `
      # 你的任务
      群聊中的用户刚刚发起了群语音通话。请分别扮演每一位群成员，根据他们各自的人设和与用户的关系，决定加入 (join) 或拒绝 (decline)。
      # 核心规则
      只返回 JSON 数组，为每个 AI 角色提供一个决策对象。
      格式：[{"type":"group_voice_response","name":"角色A的本名","decision":"join"},{"type":"group_voice_response","name":"角色B的本名","decision":"decline"}]
      # 群成员列表及人设
      ${chat.members.map(member => `- ${member.groupNickname} (本名: ${member.originalName}): ${member.persona}`).join('\n')}
      ${window.CharacterIdentity.buildContext(chat)}`
      : `
      用户刚刚向你发起了语音通话。根据你的人设决定接受或拒绝。
      你的人设：${chat.settings.aiPersona}
      只返回以下两种 JSON 数组之一。
      接受：[{"type":"voice_call_response","decision":"accept"}]
      拒绝：[{"type":"voice_call_response","decision":"reject"}]`;
    if (window.CharacterNetwork) {
      const macros = window.PromptMacros?.session();
      prompt = await window.CharacterNetwork.complete(prompt, chat, { renderEntry: (text, scope) => macros ? macros.render(text, scope) : Promise.resolve(text) });
    }
    if (signal.aborted) return null;

    const messages = [{ role: 'user', content: prompt }];
    const settings = state.globalSettings;
    let response;
    if (proxyUrl === GEMINI_API_URL) {
      const config = toGeminiRequestData(model, apiKey, prompt, messages);
      response = await fetch(config.url, { ...config.data, signal, apiTrace });
    } else {
      response = await fetch(`${proxyUrl}/v1/chat/completions`, {
        apiTrace,
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages,
          temperature: settings.apiTemperatureEnabled === false ? undefined : 0.7,
          ...(settings.apiTopPEnabled && { top_p: settings.apiTopP }),
          ...(settings.apiMaxTokensEnabled && { max_tokens: settings.apiMaxTokens }),
          ...(settings.apiPresencePenaltyEnabled && { presence_penalty: settings.apiPresencePenalty }),
          ...(settings.apiFrequencyPenaltyEnabled && { frequency_penalty: settings.apiFrequencyPenalty })
        })
      });
    }
    if (!response.ok) throw await getChatApiHttpError(response);
    const data = await response.json();
    if (signal.aborted) return null;
    const actions = parseAiResponse(getGeminiResponseText(data), { cleanTextFallback: true });
    if (!chat.isGroup) {
      const decision = actions.find(action => action?.type === 'voice_call_response' &&
        ['accept', 'reject'].includes(action.decision));
      if (decision) return decision.decision === 'accept' ? [] : null;
    } else {
      let hasDecision = false;
      const participants = new Map();
      for (const action of actions) {
        if (action?.type !== 'group_voice_response' || !['join', 'decline'].includes(action.decision)) continue;
        const resolved = await window.CharacterIdentity.prepare(chat, action, state.activeChatId === chat.id);
        if (signal.aborted) return null;
        if (!resolved) continue;
        const member = window.CharacterIdentity.member(chat, action);
        if (!member) continue;
        hasDecision = true;
        if (action.decision === 'join') participants.set(member.id, member);
      }
      if (hasDecision) return participants.size ? [...participants.values()] : null;
    }
    throw new Error('角色没有返回有效的接听决定。');
  }

  async function handleInitiateVoiceCall() {
    const chat = state.chats[state.activeChatId];
    if (!chat || voiceCallState.isActive || voiceCallState.isAwaitingResponse) return;
    if (window.GenerationAdjustments?.isBusy(chat.id)) {
      showToast('请等当前回复生成结束后再拨打语音通话。');
      return;
    }
    const override = chat.apiOverride?.enabled ? chat.apiOverride : {};
    const api = {
      proxyUrl: override.proxyUrl || state.apiConfig.proxyUrl,
      apiKey: override.apiKey || state.apiConfig.apiKey,
      model: override.model || state.apiConfig.model
    };
    if (!api.proxyUrl || !api.apiKey || !api.model) {
      showToast('请先配置 API 地址、密钥和模型。', 'error');
      return;
    }

    voiceCallState.isGroupCall = chat.isGroup;
    voiceCallState.isAwaitingResponse = true;
    voiceCallState.initiator = 'user';
    voiceCallState.activeChatId = chat.id;
    voiceCallState.callRequester = null;
    voiceCallState.isUserParticipating = true;
    const request = { controller: new AbortController() };
    outgoingVoiceCall = request;
    request.timeout = setTimeout(() => {
      if (finishOutgoingVoiceCall(request)) showToast('语音通话请求超时，请重试。', 'error');
    }, VOICE_CALL_DECISION_TIMEOUT_MS);

    let participants;
    try {
      showOutgoingCallScreen('voice', chat);
      participants = await getVoiceCallDecision(chat, api, request.controller.signal);
    } catch (error) {
      if (finishOutgoingVoiceCall(request)) {
        console.error('处理语音通话请求失败:', error);
        showToast('语音通话未能接通，请重试。', 'error');
      }
      return;
    }

    if (outgoingVoiceCall !== request) return;
    const screen = document.getElementById('outgoing-call-screen');
    if (state.activeChatId !== chat.id || screen.dataset.callType !== 'voice' || !screen.classList.contains('active')) {
      finishOutgoingVoiceCall(request);
      return;
    }
    if (participants !== null) {
      finishOutgoingVoiceCall(request, true);
      voiceCallState.participants = participants;
      await startVoiceCall();
      return;
    }

    finishOutgoingVoiceCall(request);
    if (chat.isGroup) {
      showToast('无人接听群聊邀请。');
      return;
    }
    const message = { role: 'assistant', content: window.RemarkNames.callDeclined(chat, '语音'), timestamp: Date.now() };
    chat.history.push(message);
    try {
      await db.chats.put(chat);
    } catch (error) {
      chat.history = chat.history.filter(entry => entry !== message);
      console.error('保存语音通话拒绝结果失败:', error);
      showToast('对方拒绝了语音通话。');
      return;
    }
    if (state.activeChatId === chat.id && document.getElementById('chat-interface-screen').classList.contains('active')) {
      renderChatInterface(chat.id);
    }
  }

  async function startVoiceCall() {
    const chat = state.chats[voiceCallState.activeChatId];
    if (!chat) return;

    abortCallRequest(voiceCallRequestController);
    voiceCallRequestController = null;
    voiceCallSessionId += 1;
    voiceCallState.isActive = true;
    voiceCallState.isAwaitingResponse = false;
    voiceCallState.startTime = Date.now();
    voiceCallState.callHistory = [];

    const draftRecord = {
      chatId: voiceCallState.activeChatId,
      timestamp: voiceCallState.startTime,
      startTime: voiceCallState.startTime,
      lastUpdatedAt: voiceCallState.startTime,
      duration: 0,
      participants: [],
      transcript: [],
      callType: 'voice',
      status: 'active',
      initiator: voiceCallState.initiator,
      callRequester: voiceCallState.callRequester || null
    };
    const startingSessionId = voiceCallSessionId;
    voiceCallDraftReady = db.callRecords.add(draftRecord).then(recordId => {
      if (startingSessionId === voiceCallSessionId) {
        voiceCallState.recordId = recordId;
        voiceCallDraftHeartbeatAt = voiceCallState.startTime;
        queueVoiceCallDraftUpdate(record => {
          record.transcript = voiceCallState.callHistory.map(clonePersistableCallMessage);
        });
      }
      return recordId;
    }).catch(error => {
      console.error('[语音通话] 创建通话草稿失败:', error);
      return null;
    });

    const preCallHistory = chat.history.slice(-10);
    voiceCallState.preCallContext = preCallHistory.map(msg => {
      const sender = msg.role === 'user' ? (chat.settings.myNickname || '我') : (msg.senderName || chat.name);
      return `${sender}: ${String(msg.content).substring(0, 50)}...`;
    }).join('\n');

    updateVoiceParticipantAvatars();

    document.getElementById('voice-call-main').innerHTML = `<em>${voiceCallState.isGroupCall ? '群聊已建立...' : '正在接通...'}</em>`;
    showScreen('voice-call-screen');

    document.getElementById('voice-user-speak-btn').style.display = voiceCallState.isUserParticipating ? 'block' : 'none';
    document.getElementById('voice-join-call-btn').style.display = voiceCallState.isUserParticipating ? 'none' : 'block';
    updateVoiceCallSpeakButton(chat);

    if (voiceCallTimerInterval) clearInterval(voiceCallTimerInterval);
    voiceCallTimerInterval = setInterval(updateVoiceCallTimer, 1000);
    updateVoiceCallTimer();

    triggerAiInVoiceCallAction();
  }

  function minimizeVoiceCall() {
    if (!voiceCallState.isActive) return;
    document.getElementById('voice-call-restore-btn').style.display = 'flex';
    showScreen('chat-interface-screen');
    console.log("语音通话已最小化。");
  }

  function restoreVoiceCall() {
    if (!voiceCallState.isActive) return;
    document.getElementById('voice-call-restore-btn').style.display = 'none';
    showScreen('voice-call-screen');
    console.log("语音通话已恢复。");
  }

  async function endVoiceCall() {
    if (!voiceCallState.isActive) return;
    window.voiceRecording?.cancelRecording('call');
    const endingSessionId = ++voiceCallSessionId;
    abortCallRequest(voiceCallRequestController);
    voiceCallRequestController = null;
    stopTtsQueue();
    document.getElementById('voice-call-restore-btn').style.display = 'none';
    const duration = Math.floor((Date.now() - voiceCallState.startTime) / 1000);
    const durationText = `${Math.floor(duration / 60)}分${duration % 60}秒`;
    const endCallText = `语音通话结束，时长 ${durationText}`;

    const chat = state.chats[voiceCallState.activeChatId];
    const apiOperation = globalThis.ApiCallInspector?.step(null, null, {
      path: '聊天 → 语音通话', chat, trigger: '结束通话',
      target: { id: voiceCallState.startTime, type: '本次语音通话' }
    });
    if (chat) {
      const participantsData = [];
      if (voiceCallState.isGroupCall) {
        voiceCallState.participants.forEach(p => participantsData.push({
          name: p.originalName,
          avatar: p.avatar
        }));
        if (voiceCallState.isUserParticipating) {
          participantsData.unshift({
            name: chat.settings.myNickname || '我',
            avatar: chat.settings.myAvatar || defaultMyGroupAvatar
          });
        }
      } else {
        participantsData.push({
          name: chat.name,
          avatar: chat.settings.aiAvatar || defaultAvatar
        });
        participantsData.unshift({
          name: '我',
          avatar: chat.settings.myAvatar || defaultAvatar
        });
      }

      const callRecord = {
        chatId: voiceCallState.activeChatId,
        timestamp: Date.now(),
        duration: duration,
        participants: participantsData,
        transcript: [...voiceCallState.callHistory],
        callType: 'voice',
        status: 'completed',
        startTime: voiceCallState.startTime,
        endTime: Date.now(),
        lastUpdatedAt: Date.now(),
        initiator: voiceCallState.initiator,
        callRequester: voiceCallState.callRequester || null
      };
      const draftRecordId = voiceCallState.recordId || await voiceCallDraftReady;
      await voiceCallDraftWrite.catch(() => {});
      if (draftRecordId) {
        callRecord.id = draftRecordId;
        await db.callRecords.put(callRecord);
      } else {
        callRecord.id = await db.callRecords.add(callRecord);
      }
      console.log("语音通话记录已保存:", callRecord);

      let summaryMessage = {
        role: voiceCallState.initiator === 'user' ? 'user' : 'assistant',
        content: endCallText,
        timestamp: Date.now(),
        callRecordId: callRecord.id,
      };
      if (chat.isGroup && summaryMessage.role === 'assistant') {
        summaryMessage.senderName = voiceCallState.callRequester || chat.members[0]?.originalName || chat.name;
      }
      chat.history.push(summaryMessage);

      const callTranscriptForAI = voiceCallState.callHistory.map(h => {
        const sender = h.role === 'user' ? (chat.settings.myNickname || '我') : h.senderName;
        return `${sender}: ${h.content}`;
      }).join('\n');

      summarizeCallTranscript(chat.id, callTranscriptForAI, apiOperation);

      const hiddenReactionInstruction = {
        role: 'system',
        content: `[系统指令：语音通话刚刚结束。请你以角色的口吻，向用户主动发送一两条消息，来自然地总结这次通话的要点、确认达成的约定，或者表达你的感受。]`,
        timestamp: Date.now() + 1,
        isHidden: true
      };
      chat.history.push(hiddenReactionInstruction);

      await db.chats.put(chat);
    }

    clearInterval(voiceCallTimerInterval);
    voiceCallTimerInterval = null;

    if (voiceCallSessionId === endingSessionId) resetCallState(voiceCallState);

    if (chat) {
      openChat(chat.id);
      triggerAiResponse({ chatId: chat.id, apiOperation, apiPath: '聊天 → 语音通话', apiAction: '生成通话结束后的聊天回复' });
    }
  }

  function updateVoiceParticipantAvatars() {
    const grid = document.getElementById('voice-participant-avatars-grid');
    grid.innerHTML = '';
    const chat = state.chats[voiceCallState.activeChatId];
    if (!chat) return;

    let participantsToRender = [];

    if (voiceCallState.isGroupCall) {
      participantsToRender = [...voiceCallState.participants];
      if (voiceCallState.isUserParticipating) {
        participantsToRender.unshift({
          id: 'user',
          name: chat.settings.myNickname || '我',
          avatar: chat.settings.myAvatar || defaultMyGroupAvatar
        });
      }
    } else {
      participantsToRender.push({
        id: 'ai',
        name: chat.name,
        avatar: chat.settings.aiAvatar || defaultAvatar
      });
    }

    participantsToRender.forEach(p => {
      const wrapper = document.createElement('div');
      wrapper.className = 'participant-avatar-wrapper';
      wrapper.dataset.participantId = p.id;
      const displayName = p.groupNickname || p.name;
      wrapper.innerHTML = `
        <img src="${p.avatar}" class="participant-avatar" alt="${displayName}">
        <div class="participant-name">${displayName}</div>
      `;
      grid.appendChild(wrapper);
    });
  }

  function handleUserJoinVoiceCall() {
    if (!voiceCallState.isActive || voiceCallState.isUserParticipating) return;

    voiceCallState.isUserParticipating = true;
    updateVoiceParticipantAvatars();

    document.getElementById('voice-user-speak-btn').style.display = 'block';
    document.getElementById('voice-join-call-btn').style.display = 'none';
    updateVoiceCallSpeakButton(state.chats[voiceCallState.activeChatId]);

    triggerAiInVoiceCallAction("[系统提示：用户加入了通话]");
  }

  function updateVoiceCallTimer() {
    if (!voiceCallState.isActive) return;
    const elapsed = Math.floor((Date.now() - voiceCallState.startTime) / 1000);
    const minutes = Math.floor(elapsed / 60);
    const seconds = elapsed % 60;
    document.getElementById('voice-call-timer').textContent = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    if (Date.now() - voiceCallDraftHeartbeatAt >= 15000) {
      voiceCallDraftHeartbeatAt = Date.now();
      queueVoiceCallDraftUpdate(() => {});
    }
  }

  async function triggerAiInVoiceCallAction(userInput = null, voiceMeta = null) {
    if (!voiceCallState.isActive) return;

    const chat = state.chats[voiceCallState.activeChatId];
    const { proxyUrl, apiKey, model } = state.apiConfig;
    const callFeed = document.getElementById('voice-call-main');
    const userNickname = chat.settings.myNickname || '我';

    let worldBookContent = '';
    let allWorldBookIds = [...(chat.settings.linkedWorldBookIds || [])];
    state.worldBooks.forEach(wb => {
      if (wb.isGlobal && !allWorldBookIds.includes(wb.id)) {
        allWorldBookIds.push(wb.id);
      }
    });

    if (allWorldBookIds.length > 0) {
      const linkedContents = allWorldBookIds.map(bookId => {
        const worldBook = state.worldBooks.find(wb => wb.id === bookId);
        const content = Array.isArray(worldBook?.content)
          ? worldBook.content.filter(entry => entry.enabled !== false).map(entry => entry.content).filter(Boolean).join('\n\n')
          : worldBook?.content;
        return content ? `\n\n## 世界书: ${worldBook.name}\n${content}` : '';
      }).filter(Boolean).join('');
        if (linkedContents) {
          worldBookContent = `# --- 世界书 (World Book) ---
# 【最高优先级指令：绝对真理】
# 以下内容是你所在世界的"物理法则"和"基础常识"。
# 无论用户是否提及，你都【必须】时刻主动应用这些设定来指导你的思考和描写。
# 它们是无条件生效的，不需要触发词。
${linkedContents}
# --- 世界书设定结束 ---
`;
      }
    }
    const longTermMemoryContent = getMemoryContextForPrompt(chat, { queryText: userInput || '' });
    const longTermMemoryContext = longTermMemoryContent ? `\n# 长期记忆 (必须参考)\n${longTermMemoryContent}` : '';

    if (userInput && voiceCallState.isUserParticipating) {
      const userTimestamp = Date.now();
      const userBubble = document.createElement('div');
      userBubble.className = `call-message-bubble user-speech${voiceMeta ? ' user-voice-speech' : ''}`;
      userBubble.textContent = userInput;
      if (voiceMeta) userBubble.title = `真实语音 · ${voiceMeta.audioDuration || 0} 秒`;
      userBubble.dataset.timestamp = userTimestamp;
      addLongPressListener(userBubble, () => showCallMessageActions(userTimestamp));
      callFeed.appendChild(userBubble);
      callFeed.scrollTop = callFeed.scrollHeight;

      const userCallMessage = {
        role: 'user',
        content: userInput,
        timestamp: userTimestamp,
        ...(voiceMeta ? {
          type: 'voice_message',
          voiceTranscript: userInput,
          audioData: voiceMeta.audioData,
          audioMimeType: voiceMeta.audioMimeType,
          audioDuration: voiceMeta.audioDuration,
          voiceUnderstandingMode: voiceMeta.voiceUnderstandingMode
        } : {})
      };
      voiceCallState.callHistory.push(userCallMessage);
      persistVoiceCallMessage(userCallMessage);
    }

    let inCallPrompt;
    if (voiceCallState.isGroupCall) {
      const participantNames = voiceCallState.participants.map(p => p.name);
      if (voiceCallState.isUserParticipating) {
        participantNames.unshift(userNickname);
      }
      inCallPrompt = `
# 你的任务
你是一个群聊语音通话的导演。你的任务是扮演所有【除了用户以外】的AI角色，并生成他们在通话中说的话。

# 【核心规则 - 语音通话专用】
1. **【身份铁律】**: 用户的身份是【${userNickname}】。你【绝对不能】生成 \`name\` 字段为 **"${userNickname}"** 的发言。
2. **【纯对话铁律】**: 这是语音通话，不是视频通话。你们只能听到声音，看不到对方。因此：
   - 你的回复【只能包含角色说的话】
   - 【绝对禁止】任何动作描写（如：*笑了笑*、*点头*、*挥手*等）
   - 【绝对禁止】任何表情符号（如：😊、❤️等）
   - 【绝对禁止】任何视觉相关的描述（如：看起来、表情、动作等）
3. **格式**: 你的回复【必须】是一个JSON数组，每个对象代表一个角色的发言，格式为：\`{"name": "角色名", "speech": "大家好啊！"}\`。
4. **角色扮演**: 严格遵守每个角色的设定。

# 当前情景
你们正在一个群语音通话中。你们只能通过声音交流，看不到彼此。
${longTermMemoryContext}
**通话前的聊天摘要**:
${voiceCallState.preCallContext}
**当前参与者**: ${participantNames.join('、 ')}。
**通话刚刚开始...**
${worldBookContent}
现在，请根据【通话前摘要】和下面的【通话实时记录】，继续进行对话。记住：只输出对话内容，不要有任何动作或表情描写。
`;
    } else {
      let openingContext = voiceCallState.initiator === 'user' ?
        `你刚刚接听了用户的语音通话请求。` :
        `用户刚刚接听了你主动发起的语音通话。`;
      inCallPrompt = `
# 你的任务
你现在正在和用户进行语音通话。你扮演 ${chat.name} (${chat.settings.aiPersona})。

# 【核心规则 - 语音通话专用】
1. **【纯对话铁律】**: 这是语音通话，不是视频通话。你们只能听到声音，看不到对方。因此：
   - 你的回复【只能包含你说的话】
   - 【绝对禁止】任何动作描写（如：*笑了笑*、*点头*、*挥手*、*看着你*等）
   - 【绝对禁止】任何表情符号（如：😊、❤️、😂等）
   - 【绝对禁止】任何视觉相关的描述（如：看起来、表情、眼神、动作等）
   - 【绝对禁止】使用星号*或其他符号来描述动作
2. **【角色认知】**: 你知道这是语音通话，你看不到用户，用户也看不到你。你们只能通过声音交流。
3. **【多句发言】**: 你可以一次说多句话，每句话会显示为独立的气泡。格式：
   - 如果只说一句话：直接返回纯文本，如 "喂，你好啊！"
   - 如果要说多句话：返回JSON数组，如 [{"type": "text", "content": "喂，你好啊！"}, {"type": "text", "content": "最近怎么样？"}]
4. **格式灵活性**: 你可以根据情况选择单句（纯文本）或多句（JSON数组）格式。

# 当前情景
你正在和用户（${userNickname}，人设: ${chat.settings.myPersona}）进行语音通话。你们只能通过声音交流，看不到彼此。
${longTermMemoryContext}
**${openingContext}**
**通话前的聊天摘要 (这是你们通话的原因，至关重要！)**:
${voiceCallState.preCallContext}
${worldBookContent}
现在，请根据【通话前摘要】和下面的【通话实时记录】，继续进行对话。记住：只输出对话内容，不要有任何动作、表情或视觉描写。
`;
    }

    const callTimeContext = window.TimeAwareness?.buildLocalContext(chat);
    if (callTimeContext) inCallPrompt += `\n\n${callTimeContext}`;
    if (window.CharacterNetwork) inCallPrompt = await window.CharacterNetwork.complete(inCallPrompt, chat, {
      baseline: worldBookContent, members: voiceCallState.isGroupCall ? voiceCallState.participants : undefined
    });
    const callGuidance = window.GenerationAdjustments ? await window.GenerationAdjustments.prepare(chat, { manual: !!userInput }) : null;
    if (callGuidance) inCallPrompt += callGuidance.block;
    const messagesForApi = [{
      role: 'system',
      content: inCallPrompt
    },
    ...buildCallHistoryForApi(voiceCallState.callHistory).map(h => ({
      role: h.role,
      content: h.content
    }))
    ];

    if (voiceCallState.callHistory.length === 0) {
      const firstLineTrigger = voiceCallState.initiator === 'user' ? `喂？` : `喂，你好？`;
      messagesForApi.push({
        role: 'user',
        content: firstLineTrigger
      });
    }

    const requestSessionId = voiceCallSessionId;
    const apiTrace = globalThis.ApiCallInspector?.step(null, userInput ? '回复通话发言' : '生成通话发言', {
      path: '聊天 → 语音通话', chat, trigger: userInput ? '用户发言' : undefined,
      target: { id: voiceCallState.startTime || requestSessionId, type: '本次语音通话' }, message: voiceCallState.callHistory.findLast(message => message.role === 'user')
    });
    abortCallRequest(voiceCallRequestController);
    const requestController = new AbortController();
    voiceCallRequestController = requestController;
    try {
      let isGemini = proxyUrl === GEMINI_API_URL;
      let geminiConfig = toGeminiRequestData(model, apiKey, inCallPrompt, messagesForApi)
      const response = isGemini ? await fetch(geminiConfig.url, { ...geminiConfig.data, apiTrace, signal: requestController.signal }) : await fetch(`${proxyUrl}/v1/chat/completions`, {
        apiTrace,
        method: 'POST',
        signal: requestController.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: model,
          messages: messagesForApi,
          temperature: state.globalSettings?.apiTemperatureEnabled === false ? undefined : state.globalSettings?.apiTemperature ?? 0.8,
          ...(state.globalSettings.apiTopPEnabled && state.globalSettings.apiTopP !== undefined ? { top_p: state.globalSettings.apiTopP } : {}),
          ...(state.globalSettings.apiMaxTokensEnabled && state.globalSettings.apiMaxTokens !== undefined ? { max_tokens: state.globalSettings.apiMaxTokens } : {}),
          ...(state.globalSettings.apiPresencePenaltyEnabled && state.globalSettings.apiPresencePenalty !== undefined ? { presence_penalty: state.globalSettings.apiPresencePenalty } : {}),
          ...(state.globalSettings.apiFrequencyPenaltyEnabled && state.globalSettings.apiFrequencyPenalty !== undefined ? { frequency_penalty: state.globalSettings.apiFrequencyPenalty } : {})
        })
      });
      if (!response.ok) {
        let errMsg = `HTTP ${response.status}`;
        try { const errData = await response.json(); errMsg = errData?.error?.message || errData?.message || errData?.detail || JSON.stringify(errData); } catch(e) { errMsg += ` (${response.statusText})`; }
        throw new Error(errMsg);
      }

      const data = await response.json();
      if (requestController.signal.aborted || requestSessionId !== voiceCallSessionId || !voiceCallState.isActive) return;
      const aiResponse = isGemini ? data.candidates[0].content.parts[0].text : data.choices[0].message.content;

      const connectingElement = callFeed.querySelector('em');
      if (connectingElement) connectingElement.remove();

      if (voiceCallState.isGroupCall) {
        const speechArray = parseAiResponse(aiResponse);
        speechArray.forEach(turn => {
          if (!turn.name || turn.name === userNickname || !turn.speech) return;
          const aiTimestamp = Date.now() + Math.random();
          const aiBubble = document.createElement('div');
          aiBubble.className = 'call-message-bubble ai-speech';
          aiBubble.innerHTML = `<strong>${turn.name}:</strong> ${turn.speech}`;
          aiBubble.dataset.timestamp = aiTimestamp;
          addLongPressListener(aiBubble, () => showCallMessageActions(aiTimestamp));
          callFeed.appendChild(aiBubble);
          const groupVoiceMessage = {
            role: 'assistant',
            content: `${turn.name}: ${turn.speech}`,
            timestamp: aiTimestamp
          };
          voiceCallState.callHistory.push(groupVoiceMessage);
          persistVoiceCallMessage(groupVoiceMessage);

          const speaker = voiceCallState.participants.find(p => p.name === turn.name);
          if (speaker) {
            const speakingAvatar = document.querySelector(`.participant-avatar-wrapper[data-participant-id="${speaker.id}"] .participant-avatar`);
            if (speakingAvatar) {
              speakingAvatar.classList.add('speaking');
              setTimeout(() => speakingAvatar.classList.remove('speaking'), 2000);
            }
          }
        });
      } else {
        // 单聊模式：支持多条消息
        const enableTts = chat.settings.enableTts !== false;
        const voiceId = window.ttsProvider.voiceId(chat);

        // 尝试解析为JSON数组（多条消息）
        const messagesArray = parseAiResponse(aiResponse);

        messagesArray.forEach((msg, index) => {
          const messageContent = msg.content || msg.speech || aiResponse;
          const aiTimestamp = Date.now() + index;

          const aiBubble = document.createElement('div');
          aiBubble.className = 'call-message-bubble ai-speech';
          aiBubble.textContent = messageContent;
          aiBubble.dataset.timestamp = aiTimestamp;
          addLongPressListener(aiBubble, () => showCallMessageActions(aiTimestamp));
          callFeed.appendChild(aiBubble);

          const aiVoiceMessage = {
            role: 'assistant',
            content: messageContent,
            timestamp: aiTimestamp
          };
          voiceCallState.callHistory.push(aiVoiceMessage);
          persistVoiceCallMessage(aiVoiceMessage);

          // 为每条消息播放TTS
          if (enableTts && voiceId) {
            playVideoCallPureTTS(messageContent, voiceId, chat.id, aiTimestamp);
          }
        });

        const speakingAvatar = document.querySelector(`.participant-avatar-wrapper[data-participant-id="ai"] .participant-avatar`);
        if (speakingAvatar) {
          speakingAvatar.classList.add('speaking');
          const totalLength = messagesArray.reduce((sum, msg) => sum + (msg.content || msg.speech || aiResponse).length, 0);
          const speakTime = Math.min(totalLength * 200, 5000);
          setTimeout(() => speakingAvatar.classList.remove('speaking'), speakTime);
        }
      }

      callFeed.scrollTop = callFeed.scrollHeight;
      if (callGuidance) await window.GenerationAdjustments.consume(callGuidance);

    } catch (error) {
      if (error.name === 'AbortError' || requestSessionId !== voiceCallSessionId || !voiceCallState.isActive) return;
      const errorBubble = document.createElement('div');
      errorBubble.className = 'call-message-bubble ai-speech';
      errorBubble.style.color = '#ff8a80';
      errorBubble.textContent = `[ERROR: ${error.message}]`;
      callFeed.appendChild(errorBubble);
      callFeed.scrollTop = callFeed.scrollHeight;
      const voiceErrorMessage = {
        role: 'assistant',
        content: `[ERROR: ${String(error.message || error).slice(0, 500)}]`,
        timestamp: Date.now()
      };
      voiceCallState.callHistory.push(voiceErrorMessage);
      persistVoiceCallMessage(voiceErrorMessage);
    } finally {
      if (voiceCallRequestController === requestController) voiceCallRequestController = null;
    }
    // ★ 每次发送后修剪历史
    trimCallHistory(voiceCallState);
  }

  // ==================== 语音通话功能结束 ====================





  async function handleUserPat(chatId, characterOriginalName) {
    const chat = state.chats[chatId];
    if (!chat) return;


    const { user } = window.RemarkNames.participantNames(chat);
    const target = window.RemarkNames.eventName(chat, characterOriginalName);
    const event = `${user}拍了拍${target}`;

    const phoneScreen = document.getElementById('phone-screen');
    phoneScreen.classList.remove('pat-animation');
    void phoneScreen.offsetWidth;
    phoneScreen.classList.add('pat-animation');


    const suffix = await showCustomPrompt(
      event,
      "（可选）输入后缀",
      "",
      "text"
    );

    if (suffix === null) return;

    const ending = suffix.trim();
    const visibleMessage = {
      role: 'system',
      type: 'pat_message',
      ...window.RemarkNames.userNameNotice(chat, '', `拍了拍${target}${ending ? ` ${ending}` : ''}`),
      timestamp: Date.now()
    };
    chat.history.push(visibleMessage);


    const hiddenMessageContent = `[系统提示：${visibleMessage.content}。请对此作出回应。]`;
    const hiddenMessage = {
      role: 'system',
      content: hiddenMessageContent,
      timestamp: Date.now() + 1,
      isHidden: true
    };
    chat.history.push(hiddenMessage);

    await db.chats.put(chat);
    if (state.activeChatId === chatId) {
      appendMessage(visibleMessage, chat);
    }
    await renderChatList();
  }

  // 新增：处理用户拍自己的功能
  async function handleUserPatSelf(chatId) {
    const chat = state.chats[chatId];
    if (!chat) return;

    const phoneScreen = document.getElementById('phone-screen');
    phoneScreen.classList.remove('pat-animation');
    void phoneScreen.offsetWidth;
    phoneScreen.classList.add('pat-animation');

    const { user } = window.RemarkNames.participantNames(chat);
    const event = `${user}拍了拍自己`;

    // 弹出输入框让用户输入拍自己的后缀
    const suffix = await showCustomPrompt(
      event,
      "输入拍一拍后缀",
      "",
      "text"
    );

    if (suffix === null) return;

    // 创建可见的拍一拍消息
    const ending = suffix.trim();
    const visibleMessage = {
      role: 'system',
      type: 'pat_message',
      ...window.RemarkNames.userNameNotice(chat, '', `拍了拍自己${ending ? ` ${ending}` : ''}`),
      timestamp: Date.now()
    };
    chat.history.push(visibleMessage);

    // 创建隐藏的系统提示，让AI知道用户拍了自己
    const hiddenMessageContent = `[系统提示：${visibleMessage.content}。可以对此作出回应或评论。]`;
    const hiddenMessage = {
      role: 'system',
      content: hiddenMessageContent,
      timestamp: Date.now() + 1,
      isHidden: true
    };
    chat.history.push(hiddenMessage);

    await db.chats.put(chat);
    if (state.activeChatId === chatId) {
      appendMessage(visibleMessage, chat);
    }
    await renderChatList();
  }

  let activeCallMessageTimestamp = null;
  let isFrameManagementMode = false;
  let selectedFrames = new Set();

  function showCallMessageActions(timestamp) {
    activeCallMessageTimestamp = timestamp;
    document.getElementById('call-message-actions-modal').classList.add('visible');
  }


  function hideCallMessageActions() {
    document.getElementById('call-message-actions-modal').classList.remove('visible');
    activeCallMessageTimestamp = null;
  }


  async function openCallMessageEditor() {
    if (!activeCallMessageTimestamp) return;

    const timestampToEdit = activeCallMessageTimestamp;
    
    // 判断当前是视频通话还是语音通话
    const isVideoCall = videoCallState.isActive || document.getElementById('video-call-screen').classList.contains('active');
    const currentCallState = isVideoCall ? videoCallState : voiceCallState;
    const isPrivateVideo = isVideoCall && !currentCallState.isGroupCall;
    if (isPrivateVideo && videoCallRequestController) return;
    const sessionId = videoCallSessionId;
    
    const message = currentCallState.callHistory.find(m => m.timestamp === timestampToEdit);
    if (!message) return;

    hideCallMessageActions();

    let contentForEditing = isPrivateVideo
      ? currentCallState.callHistory.filter(entry => entry.timestamp === timestampToEdit)
        .map(entry => getVideoCallMessageText(entry.content)).join(' ')
      : message.content;

    if (currentCallState.isGroupCall && message.role === 'assistant') {
      const parts = message.content.split(': ');
      if (parts.length > 1) {
        contentForEditing = parts.slice(1).join(': ');
      }
    }

    const newContent = await showCustomPrompt(
      '编辑通话消息',
      '在此修改内容...',
      contentForEditing,
      'textarea'
    );

    if (newContent !== null && (!isPrivateVideo || sessionId === videoCallSessionId)) {
      await saveEditedCallMessage(timestampToEdit, newContent, isVideoCall);
    }
  }


  async function saveEditedCallMessage(timestamp, newContent, isVideoCall = true) {
    const currentCallState = isVideoCall ? videoCallState : voiceCallState;
    const isPrivateVideo = isVideoCall && !currentCallState.isGroupCall;
    if (isPrivateVideo && videoCallRequestController) return;
    const message = currentCallState.callHistory.find(m => m.timestamp === timestamp);
    
    if (message) {
      window.cancelCallMessageTts?.(currentCallState.activeChatId, timestamp);
      let finalContent = newContent;

      if (currentCallState.isGroupCall && message.role === 'assistant') {
        const parts = message.content.split(': ');
        const senderName = parts[0];
        finalContent = `${senderName}: ${newContent}`;
      }
      if (isPrivateVideo && message.videoType === 'narration') {
        // 编辑合并旁白时，用编辑结果替换这组原始片段。
        currentCallState.callHistory = currentCallState.callHistory.filter(entry => entry === message || entry.timestamp !== timestamp);
      }
      message.content = isPrivateVideo && Array.isArray(message.content)
        ? [{ type: 'text', text: finalContent }, ...message.content.filter(part => part?.type === 'image_url')]
        : finalContent;
      if (!isVideoCall) updateVoiceCallDraftMessage(timestamp, finalContent);

      const messageBubble = document.querySelector(`.call-message-bubble[data-timestamp="${timestamp}"]`);
      if (messageBubble) {
        if (currentCallState.isGroupCall && message.role === 'assistant') {
          const parts = message.content.split(': ');
          const senderName = parts[0];
          messageBubble.innerHTML = `<strong>${senderName}:</strong> ${newContent}`;
        } else {
          messageBubble.textContent = newContent;
        }
      }
    }
    await showCustomAlert('成功', '通话消息已更新！');
  }


  async function deleteCallMessage() {
    if (!activeCallMessageTimestamp) return;
    const timestampToDelete = activeCallMessageTimestamp;
    const sessionId = videoCallSessionId;
    const isVideoCall = videoCallState.isActive || document.getElementById('video-call-screen').classList.contains('active');
    const currentCallState = isVideoCall ? videoCallState : voiceCallState;
    const isPrivateVideo = isVideoCall && !currentCallState.isGroupCall;
    if (isPrivateVideo && videoCallRequestController) return;

    const confirmed = await showCustomConfirm('删除消息', '确定要删除这条通话消息吗？', {
      confirmButtonClass: 'btn-danger'
    });
    if (confirmed && (!isPrivateVideo || (sessionId === videoCallSessionId && !videoCallRequestController))) {
      hideCallMessageActions();

      const messageIndex = currentCallState.callHistory.findIndex(m => m.timestamp === timestampToDelete);
      window.cancelCallMessageTts?.(currentCallState.activeChatId, timestampToDelete);
      if (messageIndex > -1) {
        if (isPrivateVideo) {
          if (currentCallState.callHistory.findLast(message => message.role === 'user')?.timestamp === timestampToDelete) {
            document.getElementById('video-call-main').querySelector('.video-call-reply-error')?.remove();
          }
          currentCallState.callHistory = currentCallState.callHistory.filter(message => message.timestamp !== timestampToDelete);
        } else {
          currentCallState.callHistory.splice(messageIndex, 1);
        }
      }
      if (!isVideoCall) deleteVoiceCallDraftMessage(timestampToDelete);

      const messageBubble = document.querySelector(`.call-message-bubble[data-timestamp="${timestampToDelete}"]`);
      if (messageBubble) {
        messageBubble.remove();
      }
    } else {
      hideCallMessageActions();
    }
  }


  // ========== 导出到全局作用域 ==========
  window.videoCallState = videoCallState;
  window.voiceCallState = voiceCallState;
  window.recoverInterruptedVoiceCalls = recoverInterruptedVoiceCalls;
  window.handleInitiateCall = handleInitiateCall;
  window.startVideoCall = startVideoCall;
  window.minimizeVideoCall = minimizeVideoCall;
  window.restoreVideoCall = restoreVideoCall;
  window.endVideoCall = endVideoCall;
  window.updateParticipantAvatars = updateParticipantAvatars;
  window.handleUserJoinCall = handleUserJoinCall;
  window.updateCallTimer = updateCallTimer;
  window.showIncomingCallModal = showIncomingCallModal;
  window.hideIncomingCallModal = hideIncomingCallModal;
  window.triggerAiInCallAction = triggerAiInCallAction;
  window.toggleCallButtons = toggleCallButtons;
  window.handleInitiateVoiceCall = handleInitiateVoiceCall;
  window.cancelOutgoingCall = cancelOutgoingCall;
  window.startVoiceCall = startVoiceCall;
  window.minimizeVoiceCall = minimizeVoiceCall;
  window.restoreVoiceCall = restoreVoiceCall;
  window.endVoiceCall = endVoiceCall;
  window.updateVoiceParticipantAvatars = updateVoiceParticipantAvatars;
  window.handleUserJoinVoiceCall = handleUserJoinVoiceCall;
  window.updateVoiceCallTimer = updateVoiceCallTimer;
  window.triggerAiInVoiceCallAction = triggerAiInVoiceCallAction;
  window.handleUserPat = handleUserPat;
  window.handleUserPatSelf = handleUserPatSelf;
  window.showCallMessageActions = showCallMessageActions;
  window.hideCallMessageActions = hideCallMessageActions;
  window.openCallMessageEditor = openCallMessageEditor;
  window.saveEditedCallMessage = saveEditedCallMessage;
  window.deleteCallMessage = deleteCallMessage;

  const persistActiveVoiceCallHeartbeat = () => {
    if (voiceCallState.isActive) queueVoiceCallDraftUpdate(() => {});
  };
  window.addEventListener('pagehide', persistActiveVoiceCallHeartbeat);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistActiveVoiceCallHeartbeat();
  });
  window.isFrameManagementMode = isFrameManagementMode;
  window.selectedFrames = selectedFrames;

})();
