# Bundled Hermes plugins

## Assistant's own

- `assistant-voice-meter`: the microphone level while Hermes records, emitted as
  `plugin.assistant-voice-meter.level`. Setup installs and enables it in the Hermes home
  that `hermes serve` runs from. Its one private edge is explained in `__init__.py`.
