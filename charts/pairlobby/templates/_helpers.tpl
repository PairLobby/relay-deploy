{{/* Names and labels. */}}
{{- define "pairlobby.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "pairlobby.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "pairlobby.labels" -}}
{{ include "pairlobby.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "pairlobby.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag -}}
{{- end -}}
{{- end -}}

{{/* Non-secret settings shared by the init materializer and the refresh sidecar. */}}
{{- define "pairlobby.materializerEnv" -}}
- {name: PAIRLOBBY_K8S_CREATE_TOKEN_KEY, value: {{ .Values.existingSecret.createTokenKey | quote }}}
- {name: PAIRLOBBY_K8S_MEMBERS_KEY, value: {{ .Values.existingSecret.membersKey | quote }}}
- {name: PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME, value: create-token}
- {name: PAIRLOBBY_DEPLOY_MEMBERS_NAME, value: members.jsonl}
{{- end -}}

{{- define "pairlobby.dataClaim" -}}
{{- default (printf "%s-data" (include "pairlobby.fullname" .)) .Values.persistence.data.existingClaim -}}
{{- end -}}

{{- define "pairlobby.backupsClaim" -}}
{{- default (printf "%s-backups" (include "pairlobby.fullname" .)) .Values.persistence.backups.existingClaim -}}
{{- end -}}

{{/*
Guards that hold even when schema validation is skipped (helm --skip-schema-validation).
*/}}
{{- define "pairlobby.validate" -}}
{{- if ne (int .Values.replicas) 1 -}}
{{- fail "replicas must be 1: one pod owns the SQLite database" -}}
{{- end -}}
{{- if not .Values.endpoint -}}
{{- fail "endpoint is required, e.g. https://relay.example.test" -}}
{{- end -}}
{{- if not (regexMatch "^(https://[a-z0-9]([-a-z0-9.]*[a-z0-9])?(:[0-9]{1,5})?|http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]{1,5})?)$" .Values.endpoint) -}}
{{- fail "endpoint must be an https origin, or an http loopback origin for port-forwarding" -}}
{{- end -}}
{{- if not .Values.existingSecret.name -}}
{{- fail "existingSecret.name is required: the chart never creates or renders secret values" -}}
{{- end -}}
{{- if eq .Values.existingSecret.createTokenKey .Values.existingSecret.membersKey -}}
{{- fail "existingSecret.createTokenKey and membersKey must differ" -}}
{{- end -}}
{{- if ne .Values.persistence.attestPersistentBlockStorage true -}}
{{- fail "set persistence.attestPersistentBlockStorage=true to attest the StorageClass provisions persistent local/block CSI volumes" -}}
{{- end -}}
{{- if or (lt (int .Values.shutdownGraceSeconds) 10) (gt (int .Values.shutdownGraceSeconds) 300) -}}
{{- fail "shutdownGraceSeconds must be between 10 and 300" -}}
{{- end -}}
{{- if and .Values.persistence.data.existingClaim (eq .Values.persistence.data.existingClaim .Values.persistence.backups.existingClaim) -}}
{{- fail "data and backups must be separate claims" -}}
{{- end -}}
{{- end -}}
