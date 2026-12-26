# Upstream and license

[Home](../README.md) · [Contributing](../CONTRIBUTING.md)

ClickSec is derived from [HyperDX](https://github.com/hyperdxio/hyperdx).
HyperDX supplies the foundation for the application, query interface,
dashboards, alerts, CLI, and collector integration. ClickSec adds its own
product presentation and development on top of that codebase. Credit remains
with the upstream authors and contributors.

## ClickSec license

ClickSec is Copyright (C) 2026 S6 Studios and is licensed under the
[GNU Affero General Public License, version 3 only](../LICENSE)
(`AGPL-3.0-only`). The [NOTICE](../NOTICE) file summarises the copyright and
third-party terms.

The license comes without any warranty.

## Where the source of your version is

The public source is at <https://github.com/s6securitylabs/clicksec>.

- **You use the web page:** the sign-in page and the **Help** menu have a link
  to the source of exactly the version that is running.
- **You only have an image:** it says where its source is, and the exact
  revision:

  ```bash
  docker image inspect --format '{{json .Config.Labels}}' IMAGE
  docker run --rm --entrypoint cat IMAGE /licenses/clicksec/SOURCE.txt
  ```

  The same folder in the image has the licenses of everything else in it.
  [NOTICE](../NOTICE) says which file is for what.

## If you change ClickSec

If you let others use your changed version over a network, section 13 of the
license requires you to offer them its source. Put your own address in your
settings file before you build, and commit your changes first, so that the
revision is right:

```bash
CLICKSEC_SOURCE_URL=https://git.example.com/you/clicksec
CLICKSEC_RELEASE_REVISION=THE_COMMIT_YOU_BUILD
```

The web page and the images then lead to your source. The page shows a link only
for an `https://` or `http://` address.

## Upstream HyperDX code

HyperDX is licensed under the MIT License, which allows its code to be combined
into an AGPL-licensed work. The MIT terms still require the HyperDX copyright
notice and permission notice in every copy or substantial portion, so they are
kept in [licenses/HyperDX-MIT.txt](../licenses/HyperDX-MIT.txt) and reproduced
below. The HyperDX code itself remains available under MIT from upstream.
ClickSec's changes and additions are AGPL-3.0-only, so the combined work is
distributed under AGPL-3.0-only.

```text
MIT License

Copyright (c) 2023 DeploySentinel, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenTelemetry-derived code

Files that carry `Copyright The OpenTelemetry Authors` and
`SPDX-License-Identifier: Apache-2.0` come from OpenTelemetry Collector sources
and stay under the [Apache License 2.0](../licenses/Apache-2.0.txt). Files that
S6 Studios changed say so in their header. Apache-2.0 code may be included in a
GPLv3-family work such as this one, but not the other way round.

## Names

Root [package metadata](../package.json) remains private `hyperdx` version
`2.0.0`. Workspace names such as `@hyperdx/api`, `@hyperdx/app`, and
`@hyperdx/cli`, the `hdx` executable, and `HYPERDX_*` settings are retained
contracts. Use the documented names rather than substituting `CLICKSEC_*`
settings that do not exist. This release documentation does not rename packages
or claim published ClickSec artifacts.

## Dependencies

Everything else keeps its own license. [NOTICE](../NOTICE) lists what is in the
images. The websites, images and support channels of HyperDX and the other
projects belong to them; they do not support ClickSec.

**MongoDB** is under the Server Side Public License, not under an open-source
license. We ship a build file that takes the unchanged MongoDB server from its
official image. We do not ship MongoDB code or an image with MongoDB in it, and
we do not offer MongoDB as a service.
