# Changelog

All notable changes to this project will be documented in this file.

# [1.2.0](https://github.com/NanoForge-dev/Editor/compare/1.1.1...1.2.0) - (2026-12-10)

## Bug Fixes

- **editor:** Stop zod's eval probe breaking the hosted page's content security policy (#409) ([8750c34](https://github.com/NanoForge-dev/Editor/commit/8750c3434aee54f74572023aefd5f9afc1563d45)) by @Exeloo

## Features

- **editor:** Set up an empty project with nf new questions or a template (#408) ([a7ce3b4](https://github.com/NanoForge-dev/Editor/commit/a7ce3b4d6aa37821ff222f24e2c6a9d598e4a192)) by @Exeloo

# [1.1.1](https://github.com/NanoForge-dev/Editor/compare/1.1.0...1.1.1) - (2026-12-07)

## Bug Fixes

- **editor:** Build the example plugin before the e2e run and stop pnpm examples following symlinks (#376) ([a26660d](https://github.com/NanoForge-dev/Editor/commit/a26660d2589486e626d443a47c9f1eb7fc89797f)) by @Exeloo
- **ui:** Move between the top menus with the arrow keys (#383) ([b5407f6](https://github.com/NanoForge-dev/Editor/commit/b5407f6ff52d9a86b0f8a60cc7a3435f1dcfd9ec)) by @Exeloo
- **ui:** Reach a maximized panel with f6 and keep tabs direct children of their tab list (#374) ([7b06b5e](https://github.com/NanoForge-dev/Editor/commit/7b06b5e3672a2b5ff4ddc1f3e4a79d9eb4baa8f4)) by @Exeloo
- **console:** Expose the problems as a tree of files and problems (#382) ([8d4c35a](https://github.com/NanoForge-dev/Editor/commit/8d4c35a71701b8b9fb42f68354740a6503133770)) by @Exeloo
- **ui:** Announce and show the on or off state of toggle menu entries (#381) ([a4f0f4e](https://github.com/NanoForge-dev/Editor/commit/a4f0f4e239e2ce18b78d318374412ed5629531ac)) by @Exeloo
- **git:** Make the commit panel change list a tree and wrap the log filter bar (#377) ([1635206](https://github.com/NanoForge-dev/Editor/commit/1635206cc38413aad51c85f130ff7c22e1e09593)) by @Exeloo
- **editor:** Make no signed-in rpc call from a signed-out hosted editor (#388) ([75311c8](https://github.com/NanoForge-dev/Editor/commit/75311c840092f5ed9a9831cc53941ab8fc639bc8)) by @Exeloo
- **server-core:** Gate package and project plugin changes on a trusted folder (#386) ([b1d7705](https://github.com/NanoForge-dev/Editor/commit/b1d770517e35b8f8c392f5dda3d80de4c0a790f7)) by @Exeloo
- **ui:** Move and resize floating windows from the keyboard (#373) ([67c576e](https://github.com/NanoForge-dev/Editor/commit/67c576e9a4f4aaf711247c974ee9e9c395217abc)) by @Exeloo
- **project:** Trust a folder before the window loads it when opening with trust (#372) ([e98d470](https://github.com/NanoForge-dev/Editor/commit/e98d4701653f4c9e1ef53891671e32971fb2149c)) by @Exeloo
- **file-manager:** Show the file grid focus and take its play button out of the tab order (#370) ([a3d7a07](https://github.com/NanoForge-dev/Editor/commit/a3d7a0765ae1bc825cba728d6f6d8cf7745a3ef1)) by @Exeloo
- **ecs:** Zoom and pan the scene view from the keyboard (#369) ([d081baf](https://github.com/NanoForge-dev/Editor/commit/d081baf6217c350361dbf1a75bdf35df6881fc30)) by @Exeloo
- **editor:** Say a missing folder of a link is missing before the trust prompt (#371) ([2c43089](https://github.com/NanoForge-dev/Editor/commit/2c4308958d79cb62f8d105f91268d6b7a0c9a80b)) by @Exeloo
- **editor:** Show an editor error page for unknown routes (#368) ([edb85fa](https://github.com/NanoForge-dev/Editor/commit/edb85fae77c0e5d848bcfcf73febf0369c6b7f8d)) by @Exeloo
- **editor:** Focus the loading screen errors and keep the new project dialog open (#367) ([bd5cd31](https://github.com/NanoForge-dev/Editor/commit/bd5cd31efa5164c773e2c667f3101b79b8cf7ad0)) by @Exeloo

## Performance

- **console:** Build the sources menu in one pass and only while it is open (#380) ([36c747c](https://github.com/NanoForge-dev/Editor/commit/36c747c0aa9709cbc0d014bd151e6bcd9e794b2e)) by @Exeloo

# [1.1.0](https://github.com/NanoForge-dev/Editor/compare/1.0.0...1.1.0) - (2026-11-22)

## Bug Fixes

- **editor:** Let a signed-out hosted editor start (#335) ([9e8612a](https://github.com/NanoForge-dev/Editor/commit/9e8612ab4a298504d9f9c3ae4499f97c68de0782)) by @Exeloo
- **editor:** Polish panel tips, focus, contrast and docs before testing (#329) ([1c71ac3](https://github.com/NanoForge-dev/Editor/commit/1c71ac3c03c9d13d5d2a4d3c4d02582b797d159c)) by @Exeloo

## Features

- **tooling:** Copy example games from the examples repository and keep only test games (#295) ([672ae7a](https://github.com/NanoForge-dev/Editor/commit/672ae7ad62f91e1da692b6795ce5355c6a2cc12a)) by @Exeloo

# [1.0.0](https://github.com/NanoForge-dev/Editor/compare/0.1.4...1.0.0) - (2026-11-12)

## Bug Fixes

- **editor:** Run the nightly e2e tests from apps/editor (#238) ([7489421](https://github.com/NanoForge-dev/Editor/commit/74894217988cd1c1bb51a3892b3f3e709f6da7f0)) by @Exeloo
- Improve plugin ecosystem and possibilities (#219) ([c40f831](https://github.com/NanoForge-dev/Editor/commit/c40f831d4d9dbd5793e0ca6a6ec8937eb0052b2f)) by @Exeloo
- Improve ui/ux (#213) ([587f38c](https://github.com/NanoForge-dev/Editor/commit/587f38cf30d7018e791138293f919073ff651f5a)) by @Exeloo
- Improve performance (#211) ([5f11200](https://github.com/NanoForge-dev/Editor/commit/5f112000fe6c185fffc929ef15b9f77372a835b9)) by @Exeloo
- Improve accessibility (#210) ([f86cfc5](https://github.com/NanoForge-dev/Editor/commit/f86cfc5824f6236f6255349e7a4d87655a1240dc)) by @Exeloo

## Features

- Add online handling (#220) ([53d10e4](https://github.com/NanoForge-dev/Editor/commit/53d10e4c83bb1bc429b27544d3f219a8330fc146)) by @Exeloo
- Add project adaptator to import non editor projects (#217) ([590b201](https://github.com/NanoForge-dev/Editor/commit/590b20103a55c96ec800c55e338b11231cf89782)) by @Exeloo
- Add tutorial (#216) ([1a5c510](https://github.com/NanoForge-dev/Editor/commit/1a5c510925dbe49535b6f0213c48c653f0a10dcc)) by @Exeloo
- Add cache system with OPFS (#214) ([7676f59](https://github.com/NanoForge-dev/Editor/commit/7676f59980b1c6cc95285a8511fcd5eadb510918)) by @Exeloo
- Rewrite v2 (#206) ([1b03b1d](https://github.com/NanoForge-dev/Editor/commit/1b03b1d6e1c1d76e0b242807e030ca18314c1891)) by @Exeloo

## Refactor

- Simplify interfaces (#215) ([08be7be](https://github.com/NanoForge-dev/Editor/commit/08be7be76cd982b48450bb83aefc556cdea98b71)) by @Exeloo

## Testing

- Add coverage and improve tests (#218) ([69a8a81](https://github.com/NanoForge-dev/Editor/commit/69a8a813a2dba099ee567b01f68d0b5dd9c24293)) by @Exeloo

# [0.1.5](https://github.com/NanoForge-dev/Editor/compare/0.1.4...0.1.5) - (2026-07-09)

## Bug Fixes

- **manifest-resolver:** Revert (#194) ([8a90fe4](https://github.com/NanoForge-dev/Editor/commit/8a90fe491bb5db5b3b65cf3af0cea8b1d0d9ae0c)) by @Tchips46

## Features

- Docs editor (#192) ([12b42bd](https://github.com/NanoForge-dev/Editor/commit/12b42bdc3201771d4f9709b2008b4afcb861c997)) by @bill-h4rper

# [0.1.4](https://github.com/NanoForge-dev/Editor/compare/0.1.3...0.1.4) - (2026-07-07)

## Bug Fixes

- **front:** Default values not handled because of boolean check (#190) ([08e4ebf](https://github.com/NanoForge-dev/Editor/commit/08e4ebf56ab55e7f9e7c03a4cc8b851c6c0b0c93)) by @Tchips46
- Change listeners to sub elements (#189) ([87bddfb](https://github.com/NanoForge-dev/Editor/commit/87bddfb601d0a170cf891d265b25ffd2faa114f2)) by @Exeloo
- Delete demo logs (#185) ([8ae7d5f](https://github.com/NanoForge-dev/Editor/commit/8ae7d5f04bb9dc8ac5092862a135b02ccbcf8229)) by @bill-h4rper
- Add default params to new action (#187) ([b7c1a73](https://github.com/NanoForge-dev/Editor/commit/b7c1a730d06ec1558cf3217c82e91e11dbcee6aa)) by @Exeloo

## Features

- Implements core events (#188) ([94d336b](https://github.com/NanoForge-dev/Editor/commit/94d336b0d212039c53adebb7c3525cfde0cfacf0)) by @Tchips46
- Add tab close shortcut (#186) ([c5bb79d](https://github.com/NanoForge-dev/Editor/commit/c5bb79dde28d167d115f2c946956cb6d4b346d34)) by @bill-h4rper

# [0.1.3](https://github.com/NanoForge-dev/Editor/compare/0.1.2...0.1.3) - (2026-07-02)

## Bug Fixes

- **build:** Missing -y ([04db6d5](https://github.com/NanoForge-dev/Editor/commit/04db6d529f59f7a9f536c4fc8a46107a9453cb8f)) by @MartinFillon

# [0.1.2](https://github.com/NanoForge-dev/Editor/compare/0.1.1...0.1.2) - (2026-07-02)

## Bug Fixes

- **docker:** Create fs dirs in dockerfile ([63643b2](https://github.com/NanoForge-dev/Editor/commit/63643b2065081a1dd1dc21aab378b8bc8164e7c1)) by @MartinFillon

# [0.1.1](https://github.com/NanoForge-dev/Editor/compare/0.1.0...0.1.1) - (2026-07-02)

## Bug Fixes

- Docker push ci (#181) ([0e06aaa](https://github.com/NanoForge-dev/Editor/commit/0e06aaa7c988fab735460ce454554c0b089b55c8)) by @Exeloo

# [0.1.0](https://github.com/NanoForge-dev/Editor/compare/0.0.1...0.1.0) - (2026-07-02)

## Bug Fixes

- Cross origin (#179) ([11fba7e](https://github.com/NanoForge-dev/Editor/commit/11fba7e5991a2acad317327f827c4e8c142735a9)) by @Exeloo
- Change env for prod (#177) ([e8271d2](https://github.com/NanoForge-dev/Editor/commit/e8271d2cae5bdacd785c1bfe3a3b68bd2124734d)) by @Exeloo
- Monaco type import (#169) ([51374be](https://github.com/NanoForge-dev/Editor/commit/51374bed13ce0ee75e787287483bcdb45e9f8bce)) by @bill-h4rper
- **front:** User experience details (#162) ([580354c](https://github.com/NanoForge-dev/Editor/commit/580354cd374e0b18b1b6e972b409cd37916f1349)) by @bill-h4rper
- **front:** Hot reload on enum change (#163) ([0ea19be](https://github.com/NanoForge-dev/Editor/commit/0ea19be297eead34262057ff49679217b421f33a)) by @Tchips46
- **game:** Remove old needed game start values like save (#139) ([81c526e](https://github.com/NanoForge-dev/Editor/commit/81c526e9ca3125166eaec550d72fcc7e672ae818)) by @Tchips46
- Tabs system with local storage (#104) ([5f7b546](https://github.com/NanoForge-dev/Editor/commit/5f7b5466ce7d074aaccb789014dd7617cf4b7fec)) by @bill-h4rper

## Features

- Add asset param input in components handling (#176) ([39b4406](https://github.com/NanoForge-dev/Editor/commit/39b4406aee7be1457b62ffa6777ab9890fb1a80e)) by @Exeloo
- Add github sync (#164) ([82a2d26](https://github.com/NanoForge-dev/Editor/commit/82a2d26096d01f771f61022252e665eaac47d4c7)) by @Exeloo
- Add shape drag and drop (#170) ([d1c5eea](https://github.com/NanoForge-dev/Editor/commit/d1c5eeaa5c136a485f49e9081e4a42c9df315126)) by @Exeloo
- Add assets handler in ecs tree (#173) ([3d4991c](https://github.com/NanoForge-dev/Editor/commit/3d4991cf662fcfc3ba31086f8463772258239ddf)) by @Exeloo
- Add export project (#167) ([fb82bf8](https://github.com/NanoForge-dev/Editor/commit/fb82bf808e91761a5dbeae0a286501068844581f)) by @Exeloo
- Add packages marketplace (#166) ([fc0d1cd](https://github.com/NanoForge-dev/Editor/commit/fc0d1cd9f4a852332131a20b5d4031faa740313b)) by @Exeloo
- Add packages deletion (#165) ([f0560db](https://github.com/NanoForge-dev/Editor/commit/f0560db534e2189fc514b566b3d5f864d4817689)) by @Exeloo
- **entity-inspector:** Show differents enum values as selectable list (#161) ([7f94b8f](https://github.com/NanoForge-dev/Editor/commit/7f94b8f7465cda18deccbc633352c86d0452d9e7)) by @Tchips46
- Add open code button (#151) ([ddbefdc](https://github.com/NanoForge-dev/Editor/commit/ddbefdcd3240428cc3be8d6f9cf425e36acce944)) by @Exeloo
- Add create and import package functionality (#150) ([394e65b](https://github.com/NanoForge-dev/Editor/commit/394e65b0e6206577560ce20b424141d1ce3048b6)) by @Exeloo
- Add class validator on actions bodies (#153) ([d5ae009](https://github.com/NanoForge-dev/Editor/commit/d5ae009e36b95be269c2cb0b17c67c1c32ae2a02)) by @Exeloo
- Add code editor sync with server (#148) ([4555742](https://github.com/NanoForge-dev/Editor/commit/45557426f7e2bbdfa70cb7c661b5e4edbe5658b2)) by @Exeloo
- Add docs buttons in menu (#149) ([8c768e4](https://github.com/NanoForge-dev/Editor/commit/8c768e40353c768dd19af64aa77449da43167d5f)) by @Exeloo
- Add load page and online handling (#143) ([a91d61c](https://github.com/NanoForge-dev/Editor/commit/a91d61c7def3d697311755f6efcdd03e141b43a6)) by @Exeloo
- Add ecs tree (#140) ([c70f972](https://github.com/NanoForge-dev/Editor/commit/c70f972fda9783df1c6a90b907e5f843d34fb4bb)) by @Exeloo
- **loader:** Use save to hot reload (#106) ([69ef2b0](https://github.com/NanoForge-dev/Editor/commit/69ef2b00faf08ea59f3f880b25b5210b7d80bf0e)) by @Tchips46
- **loader:** Start a game using the core-editor (#84) ([0d019c9](https://github.com/NanoForge-dev/Editor/commit/0d019c91f594ebee28f083dca6f5fabf2ce178a4)) by @Tchips46
- Migrate the project files cached from the indexedDB to OPFS (#101) ([ab2b30b](https://github.com/NanoForge-dev/Editor/commit/ab2b30b2fb04dde4b9df17f4f329b61982e6cf37)) by @bill-h4rper

## Refactor

- Clean all the backend (#107) ([1790268](https://github.com/NanoForge-dev/Editor/commit/1790268ff8b9d3c0f6ded2b384a0af2530b5aad7)) by @Exeloo

## Styling

- Fix imports order (#105) ([4361688](https://github.com/NanoForge-dev/Editor/commit/436168866b9b1a00d63c6e5de72474984f04715e)) by @Exeloo

### New Contributors

- @MartinFillon made their first contribution in #102

# [0.0.1](https://github.com/NanoForge-dev/Editor/tree/0.0.1) - (2026-04-13)

## Bug Fixes

- Add item type on content browser ([06a8b2e](https://github.com/NanoForge-dev/Editor/commit/06a8b2e819d08c2b02fc678fa7e312bc438379cb)) by @bill-h4rper

## Documentation

- Add contribution ressources (#37) ([6360ddc](https://github.com/NanoForge-dev/Editor/commit/6360ddc2f08b2d0e97e695320d7b3e63fc47aa8f)) by @Exeloo

## Features

- Add release ci (#83) ([936e137](https://github.com/NanoForge-dev/Editor/commit/936e1375e0577c9706c07714577fe60942c2ad61)) by @Exeloo
- **front:** Add game play and stop controller (#76) ([bca6977](https://github.com/NanoForge-dev/Editor/commit/bca6977ee4005891a2dc3e813a1142ddea0611b5)) by @bill-h4rper
- **front:** Project loader with file system integration (#75) ([635256c](https://github.com/NanoForge-dev/Editor/commit/635256c97e6b545375a75ecfdff6ff7d0e741faf)) by @bill-h4rper
- **back:** Cli interface for creation and project start (#72) ([0ff25c7](https://github.com/NanoForge-dev/Editor/commit/0ff25c73a6343c146cb60fc51b48a8eeabcc430b)) by @Tchips46
- **back:** File system routes and forms (#66) ([d82f73c](https://github.com/NanoForge-dev/Editor/commit/d82f73c09a355d121be408ab8d057e4f3b48b78b)) by @Tchips46
- Create output log widget with search log (#34) ([b8ada77](https://github.com/NanoForge-dev/Editor/commit/b8ada7756362b17faab7c4e18cae2d737038ba4c)) by @bill-h4rper
- Code editor (#33) ([0da2c2c](https://github.com/NanoForge-dev/Editor/commit/0da2c2c6b377541edb162ca4349685d228217e20)) by @bill-h4rper
- Component inspector (#32) ([c59cf59](https://github.com/NanoForge-dev/Editor/commit/c59cf59fef857d98808b901b11300199af67122a)) by @bill-h4rper
- Create content browser with widget system ([993d699](https://github.com/NanoForge-dev/Editor/commit/993d699830bdf0f1c6e3fcf490c625ea780a9e94)) by @bill-h4rper
- Create header with tabs and menu ([ac5d02e](https://github.com/NanoForge-dev/Editor/commit/ac5d02ec7471dc53fd43dbc1bd1fd48c3b5b853d)) by @bill-h4rper
- Create panel and widget for editor layout ([f504eff](https://github.com/NanoForge-dev/Editor/commit/f504eff7379f43901c044521f63ad8444ff436b0)) by @bill-h4rper
- Create header with tabs and menu ([86808fb](https://github.com/NanoForge-dev/Editor/commit/86808fb05d409e02da5f92c85614827b0fd5de1c)) by @bill-h4rper
- Make API base URL configurable via environment variables ([ab1d7ab](https://github.com/NanoForge-dev/Editor/commit/ab1d7ab175b9e0381f2809adcf992dcf0227cbe7)) by @Exeloo
- Add HTTP module with client initialization and RequestOptions export ([e565c70](https://github.com/NanoForge-dev/Editor/commit/e565c703ca256975e9d02db6d3c6a29119e442a9)) by @Exeloo
- Add API module with ComponentStorageRepository integration ([67d0ddc](https://github.com/NanoForge-dev/Editor/commit/67d0ddc321baa0235fa7b517d28dea3985c547e7)) by @Exeloo
- Add BaseRepository and ComponentStorageRepository for HTTP API interactions ([2ce34eb](https://github.com/NanoForge-dev/Editor/commit/2ce34ebf138349b6b4807546776dc50d81ca10dc)) by @Exeloo
- Add auth store and authentication middleware for HTTP client ([5755896](https://github.com/NanoForge-dev/Editor/commit/57558965bf109a8c1d091ece0c0dccf3a6b3182f)) by @Exeloo
- Add LoggerMiddleware and integrate svelte-sonner for error handling ([8506585](https://github.com/NanoForge-dev/Editor/commit/8506585a8275cf3c9196038f88ec730f6edb6af5)) by @Exeloo
- Add HttpClient utility with middleware support ([9e6824f](https://github.com/NanoForge-dev/Editor/commit/9e6824fc95a8620df863eb32ef80c8a5f31395a7)) by @Exeloo
- Add project loader and save system ([54f1eeb](https://github.com/NanoForge-dev/Editor/commit/54f1eebdb48a7dd461eff2c3ab5ab059c5ab2f2d)) by @Exeloo
- Add local file system ([ef6d0bd](https://github.com/NanoForge-dev/Editor/commit/ef6d0bdb0c3b9968e608ace42c554b7c9ad02fb7)) by @Exeloo
- Add file system ([a6b5683](https://github.com/NanoForge-dev/Editor/commit/a6b568345e5493f9b860e05549c025254c1bbf23)) by @Exeloo
- Init svelte ([750ec91](https://github.com/NanoForge-dev/Editor/commit/750ec91522e7d98d7f2dbe066ac8304301f9e1a1)) by @Exeloo
- Initial commit ([5d2c2d4](https://github.com/NanoForge-dev/Editor/commit/5d2c2d4f8637d6bd357aa6e55bb4d28e771e621e)) by @Exeloo

## Refactor

- Migrate app to svelte-kit (#38) ([9f43ae8](https://github.com/NanoForge-dev/Editor/commit/9f43ae8531d27a22bdfe374b4474002e708ba787)) by @Exeloo

### New Contributors

- @Exeloo made their first contribution in #93
- @bill-h4rper made their first contribution in #76
- @Tchips46 made their first contribution in #72
- @dependabot[bot] made their first contribution in #60

