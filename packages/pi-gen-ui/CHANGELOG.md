# Changelog

## [0.3.0](https://github.com/maplezzk/pi-extensions/compare/pi-gen-ui-v0.2.0...pi-gen-ui-v0.3.0) (2026-12-26)


### Features

* **pi-gen-ui:** add Perplexity decider escalation and fix typebox peer ([5de5597](https://github.com/maplezzk/pi-extensions/commit/5de5597b2b77362c66a29304b2c8fa2dab531834))
* **pi-gen-ui:** Perplexity decider escalation, judge_ui and typebox peer fix ([b4162c9](https://github.com/maplezzk/pi-extensions/commit/b4162c97a3f05134914b42eb1a16f055015d9992))
* **pi-gen-ui:** port requirement judgement tool from genui-decider ([1837472](https://github.com/maplezzk/pi-extensions/commit/18374722d1f269a37a603368fae528d8e9359d26))


### Bug Fixes

* **pi-gen-ui:** make judgment opt-in and reject invalid panels before network access ([08beec7](https://github.com/maplezzk/pi-extensions/commit/08beec7ec6e5d8ef79bf521d24fe11f8e4256a77))
* **pi-gen-ui:** restore custom model choices after clearing a panel row ([afac343](https://github.com/maplezzk/pi-extensions/commit/afac343482d52c0b609c99b0a1f4445c772a1782))
* **pi-gen-ui:** treat empty layouts as hollow even for a single candidate ([8c0fe57](https://github.com/maplezzk/pi-extensions/commit/8c0fe5797ed825e99ea0dbc4b53d7d936229543c))

## [0.2.0](https://github.com/maplezzk/pi-extensions/compare/pi-gen-ui-v0.1.0...pi-gen-ui-v0.2.0) (2026-10-05)


### Features

* **pi-gen-ui:** add a config panel and make settings take effect immediately ([b1a36a8](https://github.com/maplezzk/pi-extensions/commit/b1a36a828a91393174df32e9afdce0c73c10ae8e))
* **pi-gen-ui:** add a TypeSafe direct transport for compose_ui ([bde9985](https://github.com/maplezzk/pi-extensions/commit/bde99857a9170fd1fa65f99778e4d311028af8d0))
* **pi-gen-ui:** render json-render specs as Pi terminal panels ([1533851](https://github.com/maplezzk/pi-extensions/commit/15338515fd0fd83e8de4e8bd1dbaca4df6bc84d6))
* **pi-gen-ui:** 默认禁用插件，安装后需手动开启 ([f7aef84](https://github.com/maplezzk/pi-extensions/commit/f7aef849ca98b2180275909cc29b6e3648bac98c))
* 统一全仓库配置 UI 为 SettingsList 面板 + 新增 pi-gen-ui ([c67a8c3](https://github.com/maplezzk/pi-extensions/commit/c67a8c3356f249ef5a49699d05ad2824b2ac008a))


### Bug Fixes

* **pi-gen-ui:** close styled runs without clearing the panel background ([60726a0](https://github.com/maplezzk/pi-extensions/commit/60726a0a309319a294b85567fec184f7401e7b41))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * pi-extensions-i18n bumped from ^0.8.0 to ^0.9.0
