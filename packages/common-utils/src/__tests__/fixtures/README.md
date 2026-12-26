`qp04-v2.json.txt` is the frozen acceptance input. The text extension prevents
formatters from changing it. Version 2 differs from version 1 only in its name
and in the made-up sourcetypes, which now begin with `my:`.

SHA-256: `4fc9fe28121748cf3ea0edacf0260b9d147ee083ab493ce604b2afda9699a6ed`.

The preview tests consume only the SPL strings and required refusal codes.
Expected rows, counts, SQL templates and deduplication policy in the fixture are
not observed ClickHouse or Splunk results. Do not rewrite them to match a local
implementation; corrections require a new version.
