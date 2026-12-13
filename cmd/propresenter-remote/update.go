package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Populated by the release build. Without a pinned publisher key, executable
// updates are disabled rather than trusting an unsigned checksum.
var buildVersion = "0.0.0"
var updatePublicKey = ""

const releaseRepo = "dltkddnr04/propresenter-remote"
const releaseZip = "ProPresenter-Remote-macOS-universal.zip"
const releaseBundle = "ProPresenter Remote.app"
const releaseBinary = "ProPresenter Remote"
const maxUpdateBytes = 64 << 20
const maxExpandedBytes = 128 << 20

type releaseInfo struct {
	Tag string `json:"tag_name"`
	Draft bool `json:"draft"`
	Prerelease bool `json:"prerelease"`
	Assets []struct {
		Name string `json:"name"`
		URL string `json:"browser_download_url"`
	} `json:"assets"`
}

type updatePackage struct {
	Tag string
	Manifest []byte
	Signature []byte
	Archive []byte
}

func versionParts(s string) ([3]uint64, bool) {
	var out [3]uint64
	parts := strings.Split(s, ".")
	if len(parts) != 3 { return out, false }
	for i, p := range parts {
		v, err := strconv.ParseUint(p, 10, 32)
		if err != nil || strconv.FormatUint(v, 10) != p { return out, false }
		out[i] = v
	}
	return out, true
}

func isNewer(current, candidate string) bool {
	a, ok := versionParts(current)
	b, valid := versionParts(candidate)
	if !ok || !valid { return false }
	for i := range a {
		if a[i] != b[i] { return b[i] > a[i] }
	}
	return false
}

func allowedUpdateURL(u *url.URL) bool {
	if u.Scheme != "https" || u.User != nil || u.Port() != "" { return false }
	switch u.Hostname() {
	case "api.github.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com":
		return true
	}
	return false
}

func assetURL(r releaseInfo, name string) (string, error) {
	expected := "https://github.com/" + releaseRepo + "/releases/download/" + r.Tag + "/" + name
	n := 0
	for _, a := range r.Assets {
		if a.Name == name {
			if a.URL != expected { return "", fmt.Errorf("unexpected asset URL") }
			n++
		}
	}
	if n != 1 { return "", fmt.Errorf("missing or duplicate asset %s", name) }
	return expected, nil
}

func readBounded(r io.Reader, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil { return nil, err }
	if int64(len(b)) > limit { return nil, fmt.Errorf("update exceeds size limit") }
	return b, nil
}

func updateGET(ctx context.Context, c *http.Client, target string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil { return nil, err }
	if !allowedUpdateURL(req.URL) { return nil, fmt.Errorf("untrusted update URL") }
	req.Header.Set("User-Agent", "ProPresenter-Remote-Updater")
	resp, err := c.Do(req)
	if err != nil { return nil, err }
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK { return nil, fmt.Errorf("update HTTP %d", resp.StatusCode) }
	return readBounded(resp.Body, limit)
}

func fetchUpdate(ctx context.Context, current string) (*updatePackage, error) {
	c := &http.Client{Timeout: 30*time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !allowedUpdateURL(r.URL) { return fmt.Errorf("untrusted update redirect") }
		return nil
	}}
	b, err := updateGET(ctx, c, "https://api.github.com/repos/"+releaseRepo+"/releases/latest", 1<<20)
	if err != nil { return nil, err }
	var r releaseInfo
	if err := json.Unmarshal(b, &r); err != nil { return nil, err }
	if r.Draft || r.Prerelease || !strings.HasPrefix(r.Tag, "v") || !isNewer(current, strings.TrimPrefix(r.Tag,"v")) { return nil, nil }
	p := &updatePackage{Tag:r.Tag}
	for _, a := range []struct{name string; limit int64; out *[]byte}{
		{"SHA256SUMS",4096,&p.Manifest},
		{"SHA256SUMS.sig",4096,&p.Signature},
		{releaseZip,maxUpdateBytes,&p.Archive},
	} {
		u, err := assetURL(r, a.name)
		if err != nil { return nil, err }
		*a.out, err = updateGET(ctx,c,u,a.limit)
		if err != nil { return nil, err }
	}
	return p,nil
}

func verifyPackage(p *updatePackage, key ed25519.PublicKey, current string) error {
	if p == nil || len(key) != ed25519.PublicKeySize || !strings.HasPrefix(p.Tag,"v") || !isNewer(current,strings.TrimPrefix(p.Tag,"v")) {
		return fmt.Errorf("invalid update version or publisher key")
	}
	if len(p.Archive)>maxUpdateBytes || len(p.Manifest)>4096 || len(p.Signature)>4096 { return fmt.Errorf("update exceeds size limits") }
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(p.Signature)))
	if err != nil || !ed25519.Verify(key, append([]byte(p.Tag+"\n"),p.Manifest...),sig) { return fmt.Errorf("publisher signature invalid") }
	fields := strings.Fields(string(p.Manifest))
	if len(fields)!=2 || strings.TrimPrefix(fields[1],"*")!=releaseZip { return fmt.Errorf("invalid checksum manifest") }
	digest := sha256.Sum256(p.Archive)
	if !strings.EqualFold(fields[0],hex.EncodeToString(digest[:])) { return fmt.Errorf("archive checksum mismatch") }
	return nil
}

func extractPackage(data []byte, dest string) error {
	z, err := zip.NewReader(bytes.NewReader(data),int64(len(data)))
	if err != nil { return err }
	var total uint64
	for _, f := range z.File {
		n := strings.TrimSuffix(f.Name,"/")
		if n=="__MACOSX" || strings.HasPrefix(n,"__MACOSX/") { continue }
		if n!=releaseBundle && !strings.HasPrefix(n,releaseBundle+"/") { return fmt.Errorf("unexpected archive path") }
		if strings.Contains(n,"\\") || filepath.ToSlash(filepath.Clean(n))!=n { return fmt.Errorf("unsafe archive path") }
		target:=filepath.Join(dest,filepath.FromSlash(n))
		if f.FileInfo().IsDir() {
			if err:=os.MkdirAll(target,0755);err!=nil{return err}
			continue
		}
		if !f.Mode().IsRegular() { return fmt.Errorf("unsupported archive entry") }
		if f.UncompressedSize64>maxExpandedBytes-total { return fmt.Errorf("expanded archive too large") }
		total+=f.UncompressedSize64
		if err:=os.MkdirAll(filepath.Dir(target),0755);err!=nil{return err}
		src,err:=f.Open();if err!=nil{return err}
		dst,err:=os.OpenFile(target,os.O_CREATE|os.O_EXCL|os.O_WRONLY,f.Mode().Perm()&0755)
		if err!=nil{src.Close();return err}
		copied,err:=io.Copy(dst,io.LimitReader(src,int64(f.UncompressedSize64)+1))
		closeErr:=dst.Close();src.Close()
		if err!=nil{return err};if closeErr!=nil{return closeErr}
		if uint64(copied)!=f.UncompressedSize64{return fmt.Errorf("archive size mismatch")}
	}
	return nil
}

func stagePackage(ctx context.Context,p *updatePackage)(string,string,error){
	dir,err:=os.MkdirTemp("","pp-update-");if err!=nil{return "","",err}
	fail:=func(e error)(string,string,error){os.RemoveAll(dir);return "","",e}
	if err:=extractPackage(p.Archive,dir);err!=nil{return fail(err)}
	bundle:=filepath.Join(dir,releaseBundle)
	plist:=filepath.Join(bundle,"Contents","Info.plist")
	for k,want:=range map[string]string{"CFBundleIdentifier":"com.dltkddnr.propresenter-remote","CFBundleShortVersionString":strings.TrimPrefix(p.Tag,"v"),"CFBundleExecutable":releaseBinary}{
		out,e:=exec.CommandContext(ctx,"/usr/bin/plutil","-extract",k,"raw","-o","-",plist).Output()
		if e!=nil || strings.TrimSpace(string(out))!=want{return fail(fmt.Errorf("bundle metadata mismatch: %s",k))}
	}
	if err:=exec.CommandContext(ctx,"/usr/bin/codesign","--verify","--deep","--strict",bundle).Run();err!=nil{return fail(fmt.Errorf("bundle code integrity failed: %w",err))}
	exe:=filepath.Join(bundle,"Contents","MacOS",releaseBinary)
	info,err:=os.Stat(exe);if err!=nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111==0{return fail(fmt.Errorf("backend executable missing"))}
	return exe,dir,nil
}

func updateCachePath() (string,error) {
	dir,err:=os.UserCacheDir();if err!=nil{return "",err}
	return filepath.Join(dir,"ProPresenter Remote","verified-update.json"),nil
}

func readUpdateCache() (*updatePackage,error) {
	p,err:=updateCachePath();if err!=nil{return nil,err}
	f,err:=os.Open(p);if err!=nil{return nil,err};defer f.Close()
	b,err:=readBounded(f,2*maxUpdateBytes);if err!=nil{return nil,err}
	var candidate updatePackage
	if err:=json.Unmarshal(b,&candidate);err!=nil{return nil,err}
	return &candidate,nil
}

func writeUpdateCache(p *updatePackage) error {
	target,err:=updateCachePath();if err!=nil{return err}
	if err:=os.MkdirAll(filepath.Dir(target),0700);err!=nil{return err}
	f,err:=os.CreateTemp(filepath.Dir(target),".update-");if err!=nil{return err}
	defer os.Remove(f.Name())
	err=json.NewEncoder(f).Encode(p)
	closeErr:=f.Close()
	if err!=nil{return err};if closeErr!=nil{return closeErr}
	return os.Rename(f.Name(),target)
}

func(s *backendSupervisor) checkUpdates(ctx context.Context) {
	if os.Getenv("PP_DISABLE_NATIVE_UPDATES") == "1" { return }
	raw,err:=base64.StdEncoding.DecodeString(updatePublicKey)
	if err!=nil || len(raw)!=ed25519.PublicKeySize { log.Print("native updates disabled: publisher key not provisioned"); return }
	key:=ed25519.PublicKey(raw)
	current:=buildVersion
	apply:=func(p *updatePackage) bool {
		if err:=verifyPackage(p,key,current);err!=nil{return false}
		stageCtx,cancel:=context.WithTimeout(ctx,30*time.Second)
		defer cancel()
		exe,dir,err:=stagePackage(stageCtx,p)
		if err!=nil{log.Printf("native update staging failed: %v",err);return false}
		if err:=s.replaceStaged(stageCtx,exe,dir);err!=nil{log.Print("native update deferred; existing backend retained");return false}
		current=strings.TrimPrefix(p.Tag,"v")
		log.Printf("native backend updated to %s without restarting controller",current)
		return true
	}
	if cached,err:=readUpdateCache();err==nil{apply(cached)}
	check:=func(){
		fetchCtx,cancel:=context.WithTimeout(ctx,90*time.Second)
		defer cancel()
		p,err:=fetchUpdate(fetchCtx,current)
		if err!=nil{log.Printf("native update check failed: %v",err);return}
		if p!=nil && apply(p){
			if err:=writeUpdateCache(p);err!=nil{log.Print("native update cache could not be saved")}
		}
	}
	check()
	ticker:=time.NewTicker(15*time.Minute);defer ticker.Stop()
	for{
		select{
		case <-ctx.Done():return
		case <-ticker.C:check()
		}
	}
}
