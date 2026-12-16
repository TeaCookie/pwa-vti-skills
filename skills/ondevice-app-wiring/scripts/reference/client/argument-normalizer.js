(function attachNeedleArgumentNormalizer(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.NeedleArgumentNormalizer = api;
})(typeof window !== 'undefined' ? window : globalThis, function createArgumentNormalizer() {
  'use strict';

  const TOOL_NAMES = Object.freeze([
    'get_light_status', 'get_clock_time', 'read_logs', 'get_terminal_history',
    'toggle_light', 'set_log_entry', 'delete_log_entry', 'clear_logs', 'export_logs'
  ]);
  const TOOL_SET = new Set(TOOL_NAMES);
  const COLUMNS = Object.freeze(['blue', 'yellow', 'red']);
  const LIGHTS = Object.freeze(['blue-left', 'blue-right', 'yellow', 'red']);
  const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  function cloneArguments(value) {
    if (value === undefined) return {};
    if (!isRecord(value)) return value;
    return { ...value };
  }

  function inferred(argument, value, reason, source) {
    return { argument, value, reason, ...(source ? { source } : {}) };
  }

  function needsClarification(call, originalArguments, inferredValues, reason, message, extra = {}) {
    return {
      status: 'needs_clarification',
      call: null,
      originalArguments,
      inferred: inferredValues,
      clarification: { reason, message, tool: call && call.name },
      ...extra
    };
  }

  function appClock(context) {
    const api = context && context.appApi;
    if (!api || typeof api.getClockTime !== 'function') return null;
    const value = api.getClockTime();
    const time = value && value.time;
    return typeof time === 'string' && TIME_PATTERN.test(time) ? time : null;
  }

  function relativeTime(value, clock) {
    if (typeof value !== 'string' || !clock) return null;
    const text = value.trim().toLowerCase().replace(/\s+/g, ' ');
    let minutes;
    let match = text.match(/^(?:about )?(\d{1,3})\s*(?:minutes?|mins?)\s+ago$/);
    if (match) minutes = Number(match[1]);
    if (minutes === undefined) {
      match = text.match(/^(?:about )?(\d{1,2})\s*(?:hours?|hrs?)\s+ago$/);
      if (match) minutes = Number(match[1]) * 60;
    }
    if (minutes === undefined && /^(?:a|an) minute ago$/.test(text)) minutes = 1;
    if (minutes === undefined && /^(?:a|an) hour ago$/.test(text)) minutes = 60;
    if (minutes === undefined && /^half an hour ago$/.test(text)) minutes = 30;
    if (minutes === undefined && /^quarter of an hour ago$/.test(text)) minutes = 15;
    if (minutes === undefined && /^(?:now|right now)$/.test(text)) minutes = 0;
    if (minutes === undefined) {
      match = text.match(/^(?:in )?(\d{1,3})\s*(?:minutes?|mins?)(?: from now)?$/);
      if (match && text.startsWith('in ')) minutes = -Number(match[1]);
    }
    if (!Number.isFinite(minutes) || minutes < -720 || minutes > 720) return null;
    const [hours, mins] = clock.split(':').map(Number);
    const total = (hours * 60 + mins - minutes + 1440) % 1440;
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' +
      String(total % 60).padStart(2, '0');
  }

  function currentLightState(api, light) {
    if (!api || typeof api.getLightStatus !== 'function') return null;
    const status = api.getLightStatus();
    const value = light === 'blue-left' ? status && status.blue && status.blue.left
      : light === 'blue-right' ? status && status.blue && status.blue.right
      : status && status[light];
    return typeof value === 'boolean' ? value : null;
  }

  function requestText(context) {
    return context && typeof context.requestText === 'string' ? context.requestText.trim().toLowerCase() : '';
  }

  function mentionedColumns(text) {
    const found = COLUMNS.filter((column) => new RegExp('\\b' + column + '\\b', 'i').test(text));
    return found;
  }

  function isLatestRequest(text) {
    return /\b(?:latest|most recent|last)\b/.test(text) &&
      /\b(?:delete|remove)\b/.test(text) && /\b(?:entry|log)\b/.test(text);
  }

  function latestEntry(api, column) {
    if (!api || typeof api.readLogs !== 'function' || !COLUMNS.includes(column)) {
      return { error: 'The application log API is unavailable, so the latest entry cannot be resolved safely.' };
    }
    const entries = api.readLogs(column);
    if (!Array.isArray(entries) || entries.length === 0) {
      return { error: 'There is no current ' + column + ' log entry to delete.' };
    }

    let candidates;
    const dated = entries.filter((entry) => entry && typeof entry.createdAt === 'string' &&
      Number.isFinite(Date.parse(entry.createdAt)));
    if (dated.length === entries.length) {
      const newest = Math.max(...dated.map((entry) => Date.parse(entry.createdAt)));
      candidates = dated.filter((entry) => Date.parse(entry.createdAt) === newest);
    } else {
      // The supported app API returns each log column in its current newest-first order.
      candidates = [entries[0]];
    }
    if (candidates.length !== 1 || !candidates[0] ||
        typeof candidates[0].time !== 'string' || !TIME_PATTERN.test(candidates[0].time)) {
      return { error: 'The latest ' + column + ' entry is ambiguous or has an invalid time.' };
    }
    const target = candidates[0];
    const sameTime = entries.filter((entry) => entry && entry.time === target.time);
    if (sameTime.length !== 1) {
      return { error: 'More than one ' + column + ' entry has the latest entry time. Nothing was selected.' };
    }
    return { time: target.time, targetSnapshot: JSON.parse(JSON.stringify(target)) };
  }

  function normalizeToolCall(input, context = {}) {
    // Preserve malformed call values exactly so the strict adapter can reject them.
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return {
        status: 'ready', call: input, originalArguments: {}, inferred: [], clarification: null
      };
    }

    const call = input;
    const name = typeof call.name === 'string' ? call.name : null;
    const originalArguments = cloneArguments(call.arguments);
    const args = cloneArguments(call.arguments);
    const inferredValues = [];
    const text = requestText(context);
    const api = context && context.appApi;

    // Preserve unknown tools and malformed argument payloads for strict adapter validation.
    if (!TOOL_SET.has(name) || !isRecord(args)) {
      return {
        status: 'ready', call: { ...call, arguments: args },
        originalArguments, inferred: inferredValues, clarification: null
      };
    }

    const result = (extra = {}) => ({
      status: 'ready',
      call: { ...call, arguments: args },
      originalArguments,
      inferred: inferredValues,
      clarification: null,
      ...extra
    });

    const bothBlueIntent = /\bboth\b.{0,24}\bblue\b|\bblue\b.{0,24}\bboth\b/.test(text);
    const blueLogIntent = bothBlueIntent && /\b(?:log|record|save|enter|mark)\b/.test(text);
    const blueLogState = /\b(?:off|not on)\b/.test(text) ? false : true;

    // "Log/record both blue" is one blue-column snapshot, not two light
    // toggles or two independently timestamped log entries.
    if (name === 'toggle_light' && blueLogIntent) {
      const logArguments = { column: 'blue', left: blueLogState, right: blueLogState };
      if (own(args, 'time')) logArguments.time = args.time;
      const normalizedLog = normalizeToolCall(
        { ...call, name: 'set_log_entry', arguments: logArguments }, context
      );
      return {
        ...normalizedLog,
        originalArguments,
        inferred: [
          ...(normalizedLog.inferred || []),
          inferred('tool', 'set_log_entry', 'A both-blue logging request is one blue-column entry.')
        ]
      };
    }

    if (name === 'toggle_light') {
      const missing = ['light', 'state'].filter((key) => !own(args, key));
      if (missing.includes('light')) {
        return needsClarification(call, originalArguments, inferredValues, 'toggle_light_missing',
          'Which light should be changed: blue left, blue right, yellow, or red?');
      }
      const explicitSetIntent = /\b(?:turn|set|switch)\b.{0,32}\b(?:on|off)\b/.test(text) ||
        /\b(?:on|off)\b.{0,20}\b(?:light|lights|indicator)\b/.test(text);
      const toggleIntent = /\b(?:toggle|switch)\b/.test(text) && !explicitSetIntent;
      if (toggleIntent) {
        const observedState = currentLightState(api, args.light);
        if (observedState === null) {
          return needsClarification(call, originalArguments, inferredValues, 'toggle_state_unavailable',
            'I cannot read the current light state safely, so I cannot toggle it.');
        }
        args.state = !observedState;
        inferredValues.push(inferred('state', args.state,
          'A toggle reverses the current application state.', 'application-state'));
        return result({ toggleResolution: { light: args.light, observedState } });
      }
      if (!own(args, 'state')) {
        const stateFromText = /\b(?:turn|set|switch)\b.{0,32}\bon\b/.test(text) ? true
          : /\b(?:turn|set|switch)\b.{0,32}\boff\b/.test(text) ? false : null;
        if (stateFromText === null) {
          return needsClarification(call, originalArguments, inferredValues, 'toggle_state_missing',
            'Should the light be turned on or off?');
        }
        args.state = stateFromText;
        inferredValues.push(inferred('state', stateFromText, 'The request explicitly specified on/off.'));
      }
    } else if (name === 'set_log_entry') {
      if (!own(args, 'column') && blueLogIntent) {
        args.column = 'blue';
        inferredValues.push(inferred('column', 'blue', 'The request refers to both halves of the blue log column.'));
      }
      if (!own(args, 'column')) {
        return needsClarification(call, originalArguments, inferredValues, 'log_column_missing',
          'Which log column should be recorded: blue, yellow, or red?');
      }
      if (args.column === 'blue' && blueLogIntent) {
        // Request-text shorthand supplies defaults only; explicit model values,
        // including false, remain authoritative.
        if (!own(args, 'left')) {
          args.left = blueLogState;
          inferredValues.push(inferred('left', blueLogState, 'Both halves are recorded together in one blue log entry.'));
        }
        if (!own(args, 'right')) {
          args.right = blueLogState;
          inferredValues.push(inferred('right', blueLogState, 'Both halves are recorded together in one blue log entry.'));
        }
      }
      if (args.column === 'blue') {
        const hasLeft = own(args, 'left'), hasRight = own(args, 'right');
        if (!hasLeft && !hasRight) {
          return needsClarification(call, originalArguments, inferredValues, 'blue_state_missing',
            'Which blue light state should be recorded: left, right, both, or neither?');
        }
        if (!hasLeft) {
          args.left = false;
          inferredValues.push(inferred('left', false, 'The request specified only the right blue light.'));
        }
        if (!hasRight) {
          args.right = false;
          inferredValues.push(inferred('right', false, 'The request specified only the left blue light.'));
        }
      } else if (args.column === 'yellow' && !own(args, 'on')) {
        return needsClarification(call, originalArguments, inferredValues, 'yellow_state_missing',
          'Should the yellow light be recorded as on or off?');
      } else if (args.column === 'red' && !own(args, 'transition')) {
        return needsClarification(call, originalArguments, inferredValues, 'red_transition_missing',
          'Was the red light turned on or turned off?');
      }

      if (own(args, 'time') && !(typeof args.time === 'string' && TIME_PATTERN.test(args.time))) {
        const clock = appClock(context);
        const resolved = relativeTime(args.time, clock);
        if (resolved === null) {
          return needsClarification(call, originalArguments, inferredValues, 'log_time_ambiguous',
            'I could not interpret that time using the application clock. Please provide a time in HH:MM format or an unambiguous relative time.');
        }
        const supplied = args.time;
        args.time = resolved;
        inferredValues.push(inferred('time', resolved, 'Resolved "' + supplied + '" against the application clock.', 'application-clock'));
      } else if (!own(args, 'time')) {
        inferredValues.push(inferred('time', null, 'The application will use its current clock time.', 'application-clock'));
      }
    } else if (name === 'delete_log_entry') {
      const columns = mentionedColumns(text);
      if (!own(args, 'column') && isLatestRequest(text) && columns.length === 1) {
        args.column = columns[0];
        inferredValues.push(inferred('column', args.column, 'The request named this log column.'));
      }
      if (!own(args, 'time') && isLatestRequest(text) && own(args, 'column')) {
        const resolved = latestEntry(api, args.column);
        if (resolved.error) {
          return needsClarification(call, originalArguments, inferredValues, 'latest_delete_unresolved', resolved.error);
        }
        args.time = resolved.time;
        inferredValues.push(inferred('time', resolved.time, 'Resolved the unique latest entry from the current application log.'));
        return result({ targetSnapshot: resolved.targetSnapshot });
      }
      if (own(args, 'time') && !(typeof args.time === 'string' && TIME_PATTERN.test(args.time))) {
        const resolved = relativeTime(args.time, appClock(context));
        if (resolved === null) {
          return needsClarification(call, originalArguments, inferredValues, 'delete_time_ambiguous',
            'I could not resolve that deletion time using the application clock. Please provide an exact HH:MM time.');
        }
        const supplied = args.time;
        args.time = resolved;
        inferredValues.push(inferred('time', resolved, 'Resolved "' + supplied + '" against the application clock.', 'application-clock'));
      }
      const missing = ['column', 'time'].filter((key) => !own(args, key));
      if (missing.length) {
        return needsClarification(call, originalArguments, inferredValues, 'delete_target_missing',
          'Please specify the log column and exact time of the entry to delete.');
      }
    } else if (name === 'read_logs') {
      const multiColumnRequest = /\b(?:read|show|list|display|get)\b.{0,48}\b(?:logs?|entries)\b/.test(text);
      if (!own(args, 'column') && multiColumnRequest) {
        const columns = mentionedColumns(text);
        if (columns.length > 1) {
          return result({ filterColumns: columns });
        }
      }
    } else if (name === 'clear_logs' && !own(args, 'column')) {
      return needsClarification(call, originalArguments, inferredValues, 'clear_column_missing',
        'Which log column should be cleared: blue, yellow, or red?');
    } else if (name === 'export_logs' && !own(args, 'format')) {
      args.format = 'json';
      inferredValues.push(inferred('format', 'json', 'JSON is the default export format.'));
    }

    return result();
  }

  return Object.freeze({ normalizeToolCall, TOOL_NAMES });
});
