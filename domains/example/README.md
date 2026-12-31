# Example domain

A minimal, harmless `domain.json` you can copy into a fresh workspace
(`gojo new demo`, then replace `domain.json` with this one and edit the
repository list). It uses public repositories only and no credentials. The
workspace is in the folder of its organization, here `base`, the name of the
bundled environment.

```sh
cp domain.json ~/gojo/base/demo/domain.json
cd ~/gojo/base/demo
gojo sync --update-lock
gojo doctor
```
