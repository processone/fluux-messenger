#include <openssl/ssl.h>
#include <openssl/err.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>

static void output(SSL *ssl, const char *text) {
  size_t left = strlen(text);
  while (left) {
    int n = SSL_write(ssl, text, (int)left);
    if (n <= 0) return;
    text += n; left -= n;
  }
}
static void attribute(const char *text, const char *key, char *out, size_t size) {
  out[0] = 0;
  char pattern[64]; snprintf(pattern, sizeof(pattern), "%s=", key);
  const char *value = strstr(text, pattern);
  if (!value) return;
  value += strlen(pattern);
  char quote = *value++;
  if (quote != '\'' && quote != '"') return;
  const char *end = strchr(value, quote);
  if (!end || (size_t)(end-value) >= size) return;
  memcpy(out, value, end-value); out[end-value] = 0;
}
static volatile sig_atomic_t active_fd = -1;
static volatile sig_atomic_t hold_handshake = 0;
static void toggle_handshake(int signal_number) {
  (void)signal_number;
  hold_handshake = !hold_handshake;
  const char *event = hold_handshake ? "{\"event\":\"hold-on\"}\n" : "{\"event\":\"hold-off\"}\n";
  if (write(STDOUT_FILENO,event,strlen(event)) < 0) _exit(3);
}
static void drop_connection(int signal_number) {
  (void)signal_number;
  if (active_fd >= 0) shutdown(active_fd, SHUT_RDWR);
}
static void session(SSL *ssl, const char *domain) {
  char buffer[65536]; size_t used = 0; int authenticated = 0;
  char user[16] = "alex";
  for (;;) {
    int got = SSL_read(ssl, buffer+used, sizeof(buffer)-used-1);
    if (got <= 0) return;
    used += got; buffer[used] = 0;
    for (;;) {
      char *start = strchr(buffer, '<');
      if (!start) { used=0; break; }
      if (start != buffer) { used -= start-buffer; memmove(buffer,start,used+1); }
      char *end = NULL;
      if (!strncmp(buffer,"<stream:stream",14)) end = strchr(buffer,'>');
      else if (!strncmp(buffer,"<?xml",5)) end = strstr(buffer,"?>") ? strstr(buffer,"?>")+1 : NULL;
      else if (!strncmp(buffer,"</stream:stream",15)) return;
      else {
        char *tagend = strchr(buffer,'>');
        if (!tagend) break;
        if (tagend > buffer && tagend[-1]=='/') end=tagend;
        else {
          char tag[32]; size_t len=0;
          while (buffer[1+len] && buffer[1+len]!=' ' && buffer[1+len]!='>' && len<sizeof(tag)-1) { tag[len]=buffer[1+len]; len++; }
          tag[len]=0;
          char closing[40]; snprintf(closing,sizeof(closing),"</%s>",tag);
          char *close=strstr(tagend+1,closing);
          if (close) end=close+strlen(closing)-1;
        }
      }
      if (!end) break;
      size_t size=end-buffer+1; char saved=buffer[size]; buffer[size]=0;
      if (!strncmp(buffer,"<stream:stream",14)) {
        char header[1024];
        snprintf(header,sizeof(header),"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='fixture-stream' version='1.0'>",domain);
        output(ssl,header);
        output(ssl, authenticated ? "<stream:features><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'/></stream:features>" : "<stream:features><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>");
      } else if (!strncmp(buffer,"<auth ",6)) {
        unsigned char decoded[1024]={0};
        const char *body=strchr(buffer,'>')+1; const char *tail=strstr(body,"</auth>");
        int length = tail ? EVP_DecodeBlock(decoded,(const unsigned char *)body,(int)(tail-body)) : -1;
        const unsigned char *name = decoded;
        if (length>0 && decoded[0]==0) name=decoded+1;
        if (length>0 && (!strcmp((const char *)name,"alex") || !strcmp((const char *)name,"second")) && !strcmp((const char *)name+strlen((const char *)name)+1,"fixture-password")) {
          strcpy(user,!strcmp((const char *)name,"alex") ? "alex" : "second"); authenticated=1;
          output(ssl,"<success xmlns='urn:ietf:params:xml:ns:xmpp-sasl'/>");
          printf("{\"event\":\"authenticated\",\"fixtureUser\":\"%s\"}\n",user); fflush(stdout);
        } else { output(ssl,"<failure xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><not-authorized/></failure>"); }
      } else if (!strncmp(buffer,"<iq ",4)) {
        char id[128],type[16],reply[4096]; attribute(buffer,"id",id,sizeof(id)); attribute(buffer,"type",type,sizeof(type));
        if (!strcmp(type,"get") || !strcmp(type,"set")) {
          if (strstr(buffer,"urn:ietf:params:xml:ns:xmpp-bind")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><bind xmlns='urn:ietf:params:xml:ns:xmpp-bind'><jid>%s@%s/native-check</jid></bind></iq>",id,user,domain);
          else if (strstr(buffer,"http://jabber.org/protocol/disco#info")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' from='%s' id='%s' type='result'><query xmlns='http://jabber.org/protocol/disco#info'><identity category='server' type='im' name='TLS reporting fixture'/><feature var='jabber:iq:roster'/></query></iq>",domain,id);
          else if (strstr(buffer,"jabber:iq:roster")) snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'><query xmlns='jabber:iq:roster'/></iq>",id);
          else snprintf(reply,sizeof(reply),"<iq xmlns='jabber:client' id='%s' type='result'/>",id);
          output(ssl,reply);
        }
      } else if (!strncmp(buffer,"<presence",9)) { puts("{\"event\":\"presence\"}"); fflush(stdout); }
      buffer[size]=saved; used-=size; memmove(buffer,buffer+size,used+1);
    }
    if (used==sizeof(buffer)-1) return;
  }
}
int main(int argc,char **argv) {
  if (argc!=8) { fprintf(stderr,"certificate key version group mode port domain\n"); return 2; }
  signal(SIGPIPE,SIG_IGN);
  signal(SIGUSR1,drop_connection);
  signal(SIGUSR2,toggle_handshake);
  SSL_CTX *ctx=SSL_CTX_new(TLS_server_method());
  int version=!strcmp(argv[3],"1.2") ? TLS1_2_VERSION : TLS1_3_VERSION;
  if (!ctx || SSL_CTX_set_min_proto_version(ctx,version)!=1 || SSL_CTX_set_max_proto_version(ctx,version)!=1 || SSL_CTX_set1_groups_list(ctx,argv[4])!=1 || SSL_CTX_use_certificate_file(ctx,argv[1],SSL_FILETYPE_PEM)!=1 || SSL_CTX_use_PrivateKey_file(ctx,argv[2],SSL_FILETYPE_PEM)!=1) { ERR_print_errors_fp(stderr); return 2; }
  int listener=socket(AF_INET,SOCK_STREAM,0); int yes=1; setsockopt(listener,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
  struct sockaddr_in addr={.sin_family=AF_INET,.sin_addr.s_addr=htonl(INADDR_LOOPBACK),.sin_port=htons(atoi(argv[6]))};
  if (bind(listener,(struct sockaddr *)&addr,sizeof(addr)) || listen(listener,8)) { perror("listen"); return 2; }
  socklen_t len=sizeof(addr); getsockname(listener,(struct sockaddr *)&addr,&len);
  printf("{\"event\":\"listening\",\"port\":%d}\n",ntohs(addr.sin_port)); fflush(stdout);
  unsigned int accepted_count=0;
  for (;;) {
    int fd=accept(listener,NULL,NULL); if (fd<0) return 2;
    active_fd=fd;
    unsigned int connection=++accepted_count;
    printf("{\"event\":\"accepted\",\"connection\":%u}\n",connection);
    if (hold_handshake) printf("{\"event\":\"handshake-held\",\"connection\":%u}\n",connection);
    while (hold_handshake) pause();
    struct timeval timeout={.tv_sec=15}; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    if (!strcmp(argv[5],"starttls")) {
      char prelude[16384]={0}; size_t used=0;
      while (!strstr(prelude,">")) { int n=recv(fd,prelude+used,sizeof(prelude)-used-1,0); if (n<=0) break; used+=n; }
      char features[1024];
      snprintf(features,sizeof(features),"<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='%s' id='starttls-fixture' version='1.0'><stream:features><starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'><required/></starttls></stream:features>",argv[7]);
      send(fd,features,strlen(features),0);
      memset(prelude,0,sizeof(prelude)); used=0;
      while (!strstr(prelude,"/>")) { int n=recv(fd,prelude+used,sizeof(prelude)-used-1,0); if (n<=0) break; used+=n; }
      const char *proceed="<proceed xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>"; send(fd,proceed,strlen(proceed),0);
    }
    SSL *ssl=SSL_new(ctx); SSL_set_fd(ssl,fd);
    if (SSL_accept(ssl)==1) {
      printf("{\"event\":\"negotiated\",\"version\":\"%s\",\"versionId\":%d,\"group\":\"%s\",\"suite\":\"%s\",\"suiteId\":%u}\n",SSL_get_version(ssl),SSL_version(ssl),SSL_get0_group_name(ssl),SSL_get_cipher_name(ssl),SSL_CIPHER_get_protocol_id(SSL_get_current_cipher(ssl))); fflush(stdout);
      timeout.tv_sec=0; setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
      session(ssl,argv[7]);
    } else ERR_print_errors_fp(stderr);
    SSL_free(ssl); active_fd=-1; close(fd);
    printf("{\"event\":\"connection-ended\",\"connection\":%u}\n",connection); puts("{\"event\":\"closed\"}"); fflush(stdout);
  }
}
