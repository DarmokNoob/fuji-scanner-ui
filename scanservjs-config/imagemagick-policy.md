# ImageMagick's `@*` policy blocks scanservjs's own stock pipelines

## The problem

Debian's ImageMagick 7 package ships `/etc/ImageMagick-7/policy.xml` with this enabled by
default:

```xml
<policy domain="path" rights="none" pattern="@*"/>
```

This blocks ImageMagick's `@filename` / `@-` syntax entirely — "treat this argument as a
file containing a list of images to read," rather than a single image path.

scanservjs's own stock, unmodified non-OCR pipelines depend on exactly this mechanism to
assemble multiple scanned pages into one document
([scan-controller.js](../../scanservjs/app-server/src/scan-controller.js)'s `finish()`
builds the page list and pipes it via stdin to a command ending in `convert @- output.pdf`).
With the policy enabled, any of scanservjs's multi-page `PDF (TIF...)` / `PDF (JPG...)`
pipelines fail with:

```
convert: no decode delegate for this image format `' @ error/constitute.c/ReadImage/746.
convert: no images defined `scan-0000.pdf' @ error/deprecate.c/ConvertImageCommand/3371.
```

Confirmed by reproducing it directly — piping a real, valid list of freshly-converted JPGs
into `convert @-` by hand fails identically. It's not a scanservjs bug, not anything in this
project's own code; it's the system policy rejecting the mechanism outright before
ImageMagick even looks at the file list's contents.

This went unnoticed for a while here because the OCR pipeline's final assembly step goes
through `tesseract -c stream_filelist=true`, a completely different mechanism unaffected by
this policy. It only surfaces on the plain (non-OCR) pipelines.

## Why this policy exists, and why it's judged safe to disable here

The policy is a post-[ImageTragick](https://imagetragick.com/) mitigation. The real risk:
if an attacker can influence *any part* of the string passed to `convert`, `@/etc/passwd` or
similar could smuggle in arbitrary file reads.

Reading `scan-controller.js`'s actual `finish()` method: the file list passed to `@-` is
**always built internally**, from an `fs.readdir()`-style listing of scanservjs's own temp
directory. It never incorporates anything from an HTTP request body, a query parameter, or
any other client-supplied value. There is no code path from "a client calls the API" to
"attacker-controlled content ends up in that file list" in this codebase as it stands.

**Scoping it narrower than a system-wide policy change was considered and ruled out.**
ImageMagick 7's policy resolution isn't overridable per-process or per-user via environment
variables — tested directly (`MAGICK_CONFIGURE_PATH` pointed at a modified policy file had
no effect on actual `convert` behavior), which is itself a reasonable security property: if
policy.xml could be trivially bypassed by anything invoking the binary, it wouldn't be much
of a policy. So the realistic choices were "leave the stock non-OCR pipelines broken" or
"disable this one policy system-wide."

**Residual risk, stated plainly:** this only remains safe as long as nothing *else* on the
same host ever shells out to ImageMagick with externally-influenced input. On a
single-purpose scanning appliance (nothing else installed that touches ImageMagick), that
holds. It would need re-evaluating if this host's role ever expands to run other services
that process untrusted input through `convert`.

## The fix

Comment out the one policy line, timestamped backup first:

```sh
F=/etc/ImageMagick-7/policy.xml
sudo cp "$F" "$F.bak-$(date +%Y%m%d-%H%M%S)"
sudo sed -i 's#<policy domain="path" rights="none" pattern="@\*"/>#<!-- disabled: scanservjs needs @- for multi-page PDF/TIF assembly; file list is always internally generated, never from external input --><!-- <policy domain="path" rights="none" pattern="@*"/> -->#' "$F"
```

Nothing else in the policy file is touched — every other restriction (delegates, coders,
resource limits) stays exactly as Debian shipped it.
