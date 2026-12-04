# Example domain

A minimal, harmless `domain.json` you can copy into a fresh workspace
(`gojo new demo`, then replace `domain.json` with this one and edit the
repository list). It uses public repositories only and no credentials.

```sh
cp domain.json ~/gojo/demo/domain.json
cd ~/gojo/demo
gojo sync --update-lock
gojo doctor
```
