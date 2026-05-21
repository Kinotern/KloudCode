# Release Copy

This directory is a sanitized copy for publishing.

- Real API keys in config.ini have been replaced with placeholders.
- Runtime logs, existing release output, and dependency folders are excluded.
- FAIA proxy supports progressive tool call streaming (content_block_start/delta/stop
  emitted as OpenAI tool_calls chunks arrive, instead of buffering until stream end).
- Run `npm install` after cloning if dependencies are needed locally.
