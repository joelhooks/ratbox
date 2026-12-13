# Build the Ratbox share card for iPhone

Add **Save to Ratbox** to the iOS share sheet. Share a file, tap **Save & copy link**, then paste the private Tailscale URL into an agent chat. Each link pins one revision. The card sends no message and the link grants no access.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Images/share-dark.png">
  <img src="Images/share-light.png" width="688" alt="Save to Ratbox beside Save to Files in the iOS actions row, then the pink-box rat and a preview of Sourdough log 🐀.txt in the card">
</picture>

The [XcodeGen project](project.yml) includes a small host app and a native Swift 6 Action Extension. You can build and preview it without Rat King, Node, a server or an Apple signing team.

## Run the example

Use a Mac with full Xcode, an iPhone simulator runtime and [XcodeGen](https://github.com/yonaskolb/XcodeGen). The deployment target is iOS 17. The example was tested with Xcode 26.6 and XcodeGen 2.46.0.

```sh
brew install xcodegen
git clone https://github.com/joelhooks/ratbox.git
cd ratbox/examples/ios
cp -n Config.example.xcconfig Local.xcconfig
xcodegen generate
open Ratbox.xcodeproj
```

1. Select the **Ratbox** scheme and an iPhone simulator. Press **⌘R** to run the host app.
2. Tap **Share sample text**. Look for the monochrome rat beside **Save to Files** in the actions row. Tap **View More** if the action is hidden.
3. Choose **Save to Ratbox**. You should see `Sourdough log 🐀.txt` (33 bytes) and both lines of the note. The simulator stops at preview because uploads require the phone’s Secure Enclave.

Press **⌘U** to run the [tests](Tests/RatboxShareTests.swift). They exercise the embedded action and artwork, mixed selections, signing, interrupted uploads, receipt checks and clipboard behavior with an in-memory service.

## Install on your iPhone

You’ll need an Apple development team and a [running Ratbox service](../../OPERATIONS.md#first-installation) reachable over Tailscale. Ask the operator for the exact HTTPS endpoint used by the agents. The phone needs no storage credentials.

1. Edit the ignored `Local.xcconfig`. Replace the sample bundle ID with a unique reverse-DNS ID you control. Enter your Apple team ID or choose your team in Xcode. Replace the example host and path.

   ```xcconfig
   RATBOX_BUNDLE_ID = org.example.MyRatbox
   RATBOX_TEAM_ID =
   RATBOX_URL = https:/$()/storage.tail-example.ts.net/ratbox
   ```

   Keep `/$()/`. Xcode expands it to `//` without treating the rest of the line as a comment. Use the lowercase `machine.tailnet.ts.net` hostname, an optional nondefault port, and `/ratbox` only if your service uses that prefix. Omit trailing slashes, queries and fragments. The URL is embedded in the extension. Keep credentials out of it.

2. In **Signing & Capabilities**, check **Automatically manage signing** and the same team on **Ratbox** and **RatboxShare**. The extension ID is the app ID plus `.ratbox`. Keep these settings in `Local.xcconfig` to survive project regeneration.
3. Pair your iPhone with Xcode, enable **Settings → Privacy & Security → Developer Mode** if prompted and connect Tailscale. Choose the phone as the run destination and run **Ratbox** with **⌘R**. Running the host installs the embedded action.
4. Open **Share** from Photos, Files or Safari. To pin the card, use **View More → Edit Actions → Other Actions**, tap the green **+** beside **Save to Ratbox**, then confirm with the checkmark. The action is in the list below the horizontal app icons.

## Authorize each phone once

**On the phone**, start with **Share sample text → Save to Ratbox → Save & copy link**. On the first authorization prompt, tap **Copy public identity**. Send the JSON to your operator through a trusted channel. The signing key stays in the Secure Enclave. The public identity expires from the clipboard after ten minutes.

**On the service host**, save that JSON as `phone-public.json`. Verify the phone’s DID and public key with the sender through a separate channel. The exported document defaults to `read`. Uploads require an explicit `write` grant, which also lets the phone read and replace files across the shared space. Run these commands with the Ratbox CLI and `jq` installed.

```sh
server="$HOME/.config/ratbox/server.json"
actor=$(jq -er '.result.document.id' phone-public.json)
ratbox --config "$server" grant --actor "$actor" --public phone-public.json --access write
```

**Back on the phone**, tap **Retry** or share the sample again if the card closed. Keep the card open until **Link copied** appears. If the phone is lost or replaced, [revoke its grant](../../OPERATIONS.md#install-and-enroll) with `ratbox --config "$server" revoke --actor "$actor"`.

## Hand a file to an agent

- Share one or more photos, videos, PDFs or other files. To preserve a web page as a PDF, open **Print** and share the PDF preview.
- Check the filename before saving. For shared text, Ratbox uses a meaningful suggested name, the share title or the first useful line. A note starting with `# Sourdough log 🐀` becomes `Sourdough log 🐀.txt`. Agents can search for that name. Files shared directly from Files keep their original names. An unnamed attachment can use the note’s title.
- Web links use the page title or hostname, such as `docs.example.org.txt`. Ratbox stores the full URL in the file and never fetches the page to name it. Generated names stay short and use a date and time when there’s no usable text.
- In Apple Notes, open **Share**, choose **Send Copy**, then **Save to Ratbox**. Check the text preview before saving. The card uses UTF-8 when Notes supplies a text copy. Formatting may be lost and an iCloud collaboration link only shares the URL. Use the Print preview to share a PDF when layout matters.
- A note can include separate files. If an item is unavailable, the card lists what it can save and warns you before upload. If nothing readable comes through, share selected text or tap **Paste** to preview text you already copied. You still choose when to save.
- Keep the card open during transfer. **Retry** reuses accepted parts and skips finished files in this session. Closing the sheet ends the transfer. Files already saved remain in the shared space.
- The card checks each receipt against the file’s size, SHA-256 and metadata, then copies one URL per line in selection order. If a batch fails partway through, you can choose to copy just the completed links.

An [enrolled agent](../../OPERATIONS.md#install-and-enroll) can use the pasted URL directly. Set `link` to one copied URL and choose a fresh destination.

```sh
ratbox inspect --ref "$link"
ratbox get --ref "$link" --to ./original
```

With [Ratbox MCP](../../README.md#mcp-over-stdio), pass the URL as `input.ref` to `Ratbox_Inspect_ask` or `ref` to `Ratbox_Get`.

## Embed the card in an existing app

Use the `RatboxShare` target in [project.yml](project.yml) as a template. The [example host](App/RatboxApp.swift) is optional.

1. Add an **Action Extension** target containing [ShareExtension](ShareExtension), [Client](Client) and [Brand.xcassets](Brand.xcassets). Use `AppIcon` as its asset catalog icon.
2. Use [Info.plist](ShareExtension/Info.plist) with its activation rule and `$(PRODUCT_MODULE_NAME).ShareViewController`. The `com.apple.ui-services` extension point puts the rat in the actions row. A Share Extension using `com.apple.share-services` goes in the apps row.
3. Set `RATBOX_URL` on the target, match the host’s signing team and version, then embed the extension in the host. The [device signer](ShareExtension/DeviceSigner.swift) uses its own device-only keychain entry and needs no App Group.

Adapted from [Rat King](https://github.com/joelhooks/rat-king). The [MIT license](LICENSE) in this directory covers the iOS example.
